import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { linuxProcessRequirement } from "../../sigma/process-identity.ts";
import { executableOnPath, isExecutableFile, isShellProgram, isStringArgv, quotePosixArg } from "../../sigma/command.ts";
import { detectContext, Herdr, herdrAvailability, herdrCliAsync, isHerdrNotFoundError, waitForShellReady, type TabInfo } from "../../sigma/herdr.ts";
import {
  createBuildDir, hasSavedBuildOutcome, jobKind, ownedJob, readBuildJson, readBuildStatus, sessionName, tmuxSocket, writeBuildJson,
  type BuildJob, type BuildOwner, type BuildResult, type BuildView, type JobKind,
} from "./store.ts";
import { effectiveStopGraceMs, validStopGrace } from "./timing.ts";

const exec = promisify(execFile);
const RUNNER = fileURLToPath(new URL("./runner.ts", import.meta.url));
const CLI_LIMIT_MS = 5_000;

export interface BuildInput {
  cwd: string;
  argv: string[];
  label?: string;
  keepTab?: boolean;
  finishedPaneTtlMs?: number;
  timeoutSeconds: number;
  kind?: JobKind;
  stopGraceMs?: number;
}

export function findExecutable(name: string, configured = ""): string {
  if (configured) {
    if (!isAbsolute(configured) || !isExecutableFile(configured)) {
      throw new Error(`Configured ${name} executable is not an executable absolute path: ${configured}`);
    }
    return realpathSync(configured);
  }
  const candidate = executableOnPath(name);
  if (candidate) return realpathSync(candidate);
  throw new Error(`${name} was not found on PATH${name === "tmux" ? "; set builds.tmuxPath in pi-sigma.json or provide tmux in the Pi environment" : ""}`);
}

function normalizeInput(input: BuildInput): BuildInput {
  const kind = input.kind === "job" ? "job" : "build";
  const noun = kind === "job" ? "task" : "build";
  if (typeof input.cwd !== "string" || !isAbsolute(input.cwd)) throw new Error(`A concrete absolute ${noun} cwd is required`);
  const cwd = realpathSync(input.cwd);
  if (!statSync(cwd).isDirectory() || [parse(cwd).root, realpathSync(homedir()), realpathSync(tmpdir())].includes(cwd)) {
    throw new Error(`The ${noun} cwd must be a project directory, not a filesystem, home or temporary root`);
  }
  if (!isStringArgv(input.argv) || input.argv.length > 64
    || input.argv.some((arg) => arg.includes("\0") || arg.length > 8192) || !input.argv[0].trim()) {
    throw new Error("Supply a non-empty argv array, not a shell command string");
  }
  const program = basename(input.argv[0]);
  if (["sudo", "su", "doas", "pkexec", "ssh", "scp", "sftp"].includes(program)) {
    throw new Error(`Pi Sigma ${noun} does not run remote commands or handle privilege escalation`);
  }
  if (isShellProgram(program)
    && input.argv.slice(1).some((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$|^--command(?:=|$)/.test(arg))) {
    throw new Error(`Use an approved ${noun} argv or an existing ${noun} script, not an inline shell command`);
  }
  if (!Number.isInteger(input.timeoutSeconds) || input.timeoutSeconds < 1 || input.timeoutSeconds > 86_400) {
    throw new Error("An explicit timeoutSeconds between 1 and 86400 is required");
  }
  if (input.stopGraceMs !== undefined && !validStopGrace(input.stopGraceMs)) {
    throw new Error("stopGraceMs must be an integer between 0 and 300000");
  }
  const stopGraceMs = effectiveStopGraceMs(input);
  const label = (typeof input.label === "string" && input.label || `${basename(cwd)} · ${program}`)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, 70);
  return { ...input, cwd, kind, stopGraceMs, label: label || noun };
}

function socketIdentity(path: string): string {
  const stat = statSync(path, { bigint: true });
  if (!stat.isSocket()) throw new Error("The recorded Herdr endpoint is not a Unix socket");
  return `${stat.dev}:${stat.ino}`;
}

function checkHerdr(job: BuildJob): void {
  const context = detectContext();
  if (!context.available || context.socketPath !== job.herdr.socket || socketIdentity(job.herdr.socket) !== job.herdr.identity) {
    throw new Error("The build's original Herdr server cannot be confirmed");
  }
}

export function bindRunnerHerdr(job: BuildJob): void {
  process.env.HERDR_ENV = "1";
  process.env.HERDR_SOCKET_PATH = job.herdr.socket;
  process.env.HERDR_BIN_PATH = job.herdr.binary;
}

function tmuxArgs(dir: string, ...args: string[]): string[] {
  // A private server per job makes exact reattach and cleanup independent of
  // the operator's tmux, TMPDIR, and user tmux configuration/hooks.
  return ["-f", "/dev/null", "-S", tmuxSocket(dir), ...args];
}

async function runTmuxCommand(job: BuildJob, dir: string, args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await exec(job.tmux, tmuxArgs(dir, ...args), { timeout: CLI_LIMIT_MS, maxBuffer: 32 * 1024, signal });
  return stdout;
}

export function tmuxCommand(job: BuildJob, dir: string, ...args: string[]): Promise<string> {
  return runTmuxCommand(job, dir, args);
}

function attachCommand(job: BuildJob, dir: string, start: boolean): string {
  const session = sessionName(job);
  const args = start
    ? ["new-session", "-s", session, process.execPath, RUNNER, dir]
    : ["attach-session", "-t", `=${session}`];
  // Only Sigma's runner is typed into a shell. The requested build argv stays
  // in the private manifest and is spawned without a shell by the runner.
  return ["env", "-u", "TMUX", "-u", "TMUX_PANE", job.tmux, ...tmuxArgs(dir, ...args)]
    .map(quotePosixArg).join(" ");
}

async function createView(herdr: Herdr, dir: string, job: BuildJob, opening = false): Promise<BuildView> {
  checkHerdr(job);
  const workspaceId = herdr.context.workspaceId;
  if (!workspaceId) throw new Error("The calling Herdr pane has no workspace ID");
  const label = `${jobKind(job)}: ${job.title} · ${job.id.slice(0, 12)}`;
  const { tab, pane } = await herdr.createChildTabAsync({ workspaceId, cwd: job.cwd, label });
  const view = { tabId: tab.tab_id, paneId: pane.pane_id, label, workspaceId, openingUntil: opening ? Date.now() + 20_000 : undefined };
  writeBuildJson(dir, "view.json", view);
  return view;
}

async function waitForView(herdr: Herdr, view: BuildView, signal: AbortSignal): Promise<void> {
  // The harmless readiness probe may be repeated. The build is never retried.
  if (!await waitForShellReady(herdr, view.paneId, { attempts: 2, timeoutMs: 1_500, signal })) {
    throw new Error("The new Herdr shell did not become ready");
  }
}

function message(error: unknown): string {
  return String(error instanceof Error ? error.message : error).slice(0, 500);
}

export async function launchBuild(
  root: string, owner: BuildOwner, input: BuildInput, tmuxPath = "", signal?: AbortSignal,
): Promise<{ dir: string; job: BuildJob }> {
  if (process.env.PI_SIGMA_CHILD === "1") throw new Error("A local parent session is required");
  const missing = linuxProcessRequirement();
  if (missing) throw new Error(`The tmux task runner ${missing}; nothing was started`);
  signal?.throwIfAborted();
  const spec = normalizeInput(input);
  const tmux = findExecutable("tmux", tmuxPath);
  const context = detectContext();
  if (!context.available || !context.socketPath || !context.workspaceId?.trim()) {
    const reason = context.reason ?? "HERDR_WORKSPACE_ID is unset";
    throw new Error(`Requires a managed Herdr workspace (${reason}). Nothing was started.`);
  }
  const identity = socketIdentity(context.socketPath);
  const herdr = new Herdr(context);
  const gate = await herdrAvailability(context, signal, CLI_LIMIT_MS);
  if (!gate.available) throw new Error(`${gate.reason}; nothing was started`);
  signal?.throwIfAborted();

  const now = Date.now();
  const job: BuildJob = {
    version: 1, id: randomUUID(), owner, cwd: spec.cwd, title: spec.label!, argv: spec.argv, path: process.env.PATH,
    keepTab: spec.keepTab === true,
    kind: spec.kind,
    finishedPaneTtlMs: spec.kind === "job" ? spec.finishedPaneTtlMs : undefined,
    stopGraceMs: spec.stopGraceMs,
    createdAt: now, deadlineAt: now + spec.timeoutSeconds * 1_000, tmux,
    herdr: { binary: findExecutable("herdr", process.env.HERDR_BIN_PATH), socket: context.socketPath, identity },
  };
  const dir = createBuildDir(root, job.id);
  writeBuildJson(dir, "job.json", job);
  let submitted = false;
  try {
    const view = await createView(herdr, dir, job);
    const startup = AbortSignal.timeout(Math.max(1, Math.min(10_000, job.deadlineAt - Date.now())));
    await waitForView(herdr, view, signal ? AbortSignal.any([startup, signal]) : startup);
    signal?.throwIfAborted();
    if (Date.now() >= job.deadlineAt) throw new Error("Build deadline expired before command submission");
    checkHerdr(job);
    submitted = true;
    await herdr.runInPaneAsync(view.paneId, attachCommand(job, dir, true), AbortSignal.timeout(CLI_LIMIT_MS));
  } catch (error) {
    if (submitted) {
      // CLI failure after submission is ambiguous. A late runner may still
      // claim this job before its deadline, so never write a competing result.
      writeBuildJson(dir, "dispatch.json", { note: `Submission not confirmed: ${message(error)}. Do not repeat the command blindly.` });
    } else {
      writeBuildJson(dir, "result.json", {
        outcome: "not_started", finishedAt: Date.now(), exitCode: null, signal: null, logSaved: false, note: message(error),
      } satisfies BuildResult);
    }
  }
  return { dir, job };
}

function finishedLabel(view: BuildView): string {
  return `${view.label} [finished]`;
}

/** The manifest is a receipt for exact IDs, not permission to close by label. */
async function inspectView(job: BuildJob, view: BuildView, signal?: AbortSignal): Promise<TabInfo | undefined> {
  checkHerdr(job);
  const opts = { timeoutMs: CLI_LIMIT_MS, signal };
  try {
    const pane = (await herdrCliAsync(["pane", "get", view.paneId], opts))?.pane;
    const tab = (await herdrCliAsync(["tab", "get", view.tabId], opts))?.tab as TabInfo | undefined;
    if (!tab || tab.tab_id !== view.tabId || tab.workspace_id !== view.workspaceId || tab.pane_count !== 1
      || (tab.label !== view.label && tab.label !== finishedLabel(view)) || pane?.pane_id !== view.paneId
      || pane?.tab_id !== view.tabId || pane?.workspace_id !== view.workspaceId) {
      throw new Error("The build tab no longer matches its creation receipt; it was left alone");
    }
    return tab;
  } catch (error) {
    // A missing pane alone does not prove that the whole tab was closed.
    if (!isHerdrNotFoundError(error)) throw error;
    try {
      await herdrCliAsync(["tab", "get", view.tabId], opts);
    } catch (tabError) {
      if (isHerdrNotFoundError(tabError)) return undefined;
      throw tabError;
    }
    throw new Error("The build tab still exists but its original pane could not be verified");
  }
}

export function canAutoCloseBuildView(focused: boolean | undefined, view: BuildView, result: BuildResult, now = Date.now()): boolean {
  return hasSavedBuildOutcome(result) && focused === false && (view.openingUntil ?? 0) <= now;
}

function sameView(a: BuildView, b: BuildView): boolean {
  return a.tabId === b.tabId && a.paneId === b.paneId && a.workspaceId === b.workspaceId && a.label === b.label;
}

export async function finishBuildView(
  dir: string, job: BuildJob, result: BuildResult,
  options?: { deferClose?: boolean; expectedView?: BuildView; signal?: AbortSignal },
): Promise<"closed" | "kept" | "detached"> {
  const signal = options?.signal;
  const view = readBuildJson<BuildView>(dir, "view.json");
  if (!view) return "detached";
  if (options?.expectedView && !sameView(view, options.expectedView)) {
    throw new Error("The recorded task view changed; the new tab was left alone");
  }
  if (!await inspectView(job, view, signal)) return "detached";
  const herdr = new Herdr();
  herdr.owned.link(view.paneId, view.tabId);
  const { pid } = await herdr.processInfoAsync(view.paneId, signal);
  const clients = (await runTmuxCommand(job, dir, ["list-clients", "-F", "#{client_pid}"], signal)).trim().split(/\s+/);
  if (!pid || !clients.includes(String(pid))) {
    throw new Error("The build pane is no longer displaying its tmux client");
  }
  // Re-read focus and the view receipt after process discovery, just before a possible close.
  const tab = await inspectView(job, view, signal);
  const current = readBuildJson<BuildView>(dir, "view.json");
  if (!tab) return "detached";
  if (!current || !sameView(current, view)) throw new Error("The recorded task view changed; its tab was left alone");
  checkHerdr(job);
  signal?.throwIfAborted();
  if (!options?.deferClose && !job.keepTab && canAutoCloseBuildView(tab.focused, current, result)) {
    await herdr.closeTabAsync(view.tabId, signal);
    return "closed";
  }
  if (tab.label !== finishedLabel(view)) {
    await herdrCliAsync(["tab", "rename", view.tabId, finishedLabel(view)], { timeoutMs: CLI_LIMIT_MS, signal });
  }
  return "kept";
}

export async function openBuildView(root: string, id: string, owner: BuildOwner, focus = true): Promise<void> {
  const { dir, job } = ownedJob(root, id, owner);
  const herdr = new Herdr();
  const view = readBuildJson<BuildView>(dir, "view.json");
  if (view && await inspectView(job, view)) {
    if (!focus) return;
    const opening = { ...view, openingUntil: Date.now() + 10_000 };
    writeBuildJson(dir, "view.json", opening);
    herdr.owned.link(view.paneId, view.tabId);
    try {
      checkHerdr(job);
      await herdr.focusTabAsync(view.tabId);
    } finally {
      finishOpening(dir, opening);
    }
    return;
  }
  const status = readBuildStatus(dir, job);
  if (status.state !== "running" && status.state !== "cancelling") {
    throw new Error(`There is no live build tab to reopen (${status.state}). Log: ${status.logPath}`);
  }
  checkHerdr(job);
  await tmuxCommand(job, dir, "has-session", "-t", `=${sessionName(job)}`);
  const gate = await herdrAvailability(herdr.context, undefined, CLI_LIMIT_MS);
  if (!gate.available) throw new Error(gate.reason);
  const next = await createView(herdr, dir, job, focus);
  try {
    await waitForView(herdr, next, AbortSignal.timeout(10_000));
    checkHerdr(job);
    await herdr.runInPaneAsync(next.paneId, attachCommand(job, dir, false), AbortSignal.timeout(CLI_LIMIT_MS));
    if (focus) await herdr.focusTabAsync(next.tabId);
  } finally {
    if (focus) finishOpening(dir, next);
  }
}

function finishOpening(dir: string, view: BuildView): void {
  const current = readBuildJson<BuildView>(dir, "view.json");
  if (current?.tabId === view.tabId && current.openingUntil === view.openingUntil) {
    writeBuildJson(dir, "view.json", { ...current, openingUntil: undefined });
  }
}

export function requestBuildCancel(root: string, id: string, owner: BuildOwner): boolean {
  const { dir, job } = ownedJob(root, id, owner);
  const status = readBuildStatus(dir, job);
  if (status.state !== "running" && status.state !== "submitted" && status.state !== "cancelling") return false;
  writeBuildJson(dir, "cancel.json", { requestedAt: Date.now() });
  return true;
}
