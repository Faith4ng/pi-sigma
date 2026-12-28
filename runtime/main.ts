import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, MouseRegion, Text } from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { installAutoName } from "./auto-name.ts";
import { installSessionCompatibility, uninstallSessionCompatibility } from "./compatibility.ts";
import { interruptPushEnabled, stalledPushEnabled, stalledPushLimit, authorizationPolicy } from "./config.ts";
import { currentSettings, loadSettings } from "./settings.ts";
import { EXA_REST_BACKEND } from "./librarian-exa-search.ts";
import { registerExaRestSearchTool } from "./librarian-exa-tool.ts";
import { createLibrarianSearchDispatch, EXA_REST_TOOL_NAME } from "./librarian-search-dispatch.ts";
import { modelFallbackBudget, resolveModelPlan } from "./model-chain.ts";
import { vetModelReference } from "./model-default.ts";
import { resolveRolePin } from "./role-override.ts";
import { loadRoleProfile, profileFallbackNotice } from "./role-profile.ts";
import { registerRoleSettingsCommand } from "./role-settings.ts";
import { readSessionRoleOverrides } from "./session-role-settings.ts";
import {
  RESULT_CUSTOM_TYPE,
  STALLED_CUSTOM_TYPE,
  INTERRUPTED_CUSTOM_TYPE,
  buildResultEnvelope,
  reportCardDetailsFromEnvelope,
  CardExpansionState,
  cardExpansionKey,
  cardLines,
  contentText,
  formatElapsedSeconds,
  formatReportEnvelope,
  renderCard,
} from "./report-card.ts";
import { reportSuppressed } from "./timer-guard.ts";
import { ParentPushPolicy, PARENT_STOP_CUSTOM_TYPE, parentStoppedFromSession } from "./parent-push-policy.ts";
import { hostState } from "./host-runtime.ts";
import { registerBuildTasks } from "./builds/extension.ts";
import { deliveredReportRounds, reportRoundKey } from "./result-delivery.ts";
import {
  automaticReadRoots,
  canonicalExistingAncestor,
  isWithin,
  resolveAccessRoot,
  resolveAuthorizedReadRoots,
  resolveAuthorizedRoots,
  resolveDefaultAccessRoot,
  resolveWorkspaceRoot,
  safeTempRoot,
  WorkspacePolicyError,
} from "./path-policy.ts";
import { openSessionPicker } from "./picker.ts";
import { authorizePathDialog, authorizationPromptMessage } from "./path-authorization.ts";
import { openLiveViewer } from "./live-viewer.ts";
import {
  closeRetainedChildTabsForSessionShutdown,
  initializeChildTabReaping,
  paneChildTabExists,
  requestDeadChildTabSweep,
  runPaneChild,
  subagentDispatchBlocker,
} from "./pane-runner.ts";
import { BlockedWaitNotifier, SuppressedPushNotifier } from "./push-notify.ts";
import { Herdr, detectContext } from "./herdr.ts";
import { StateStore } from "./storage.ts";
import { TaskManager, attemptDurationSeconds, isStalled, looksLikeProviderQuotaError, stalledForSeconds, stalledPhase } from "./task-manager.ts";
import { ROLES, type HarvestResult, type ModelPlan, type ModelTierSource, type SigmaRole, type TaskRecord } from "./types.ts";

/**
 * H2: terminal, stalled and interrupted pushes render as a structured result
 * card instead of a wall of prose.
 *
 * This is a display-layer hook only. pi keeps the custom message in the LLM
 * context exactly as pushed — `content` and `details` are untouched here (see
 * `runtime/report-card.ts` for why the derivation itself lives in a pure
 * module) — and `registerMessageRenderer` only decides how the human sees it.
 *
 * Folding follows pi's global `expanded` state (ctrl+o), with fullscreen mouse
 * toggles able to override one card: collapsed shows the one-line header plus a
 * summary line, expanded adds the meta rows, the full report body and the
 * transcript path.
 *
 * Degradation is total: `renderCard` never throws, and component construction
 * is guarded here as well, because an exception escaping into pi's event
 * dispatch would take the host session down for a purely cosmetic failure —
 * the same rule `runtime/timer-guard.ts` and `deliverPiMessage` exist for. Any
 * failure falls back to the plain `content` text, i.e. exactly what pi rendered
 * before this feature.
 *
 * The renderer's parameter types are taken from pi's own `registerMessageRenderer`
 * signature rather than re-declared here: `MessageRenderer<unknown>` hands the
 * callback its real `CustomMessage` / render-options / theme types, so a pi
 * version that renames a field fails the typecheck instead of quietly rendering
 * something wrong at the user. Every value read off the message is still
 * validated in `runtime/report-card.ts`, which treats `content` and `details`
 * as untrusted input.
 */
type PiMessageRenderer = Parameters<ExtensionAPI["registerMessageRenderer"]>[1];

// This is module-scoped rather than renderer-scoped: Pi reconstructs renderers
// while scrolling and resizing, but a fullscreen click belongs to its message.
const cardExpansionState = new CardExpansionState();

/** Rebuilds its child for every render so a click never leaves an old Box onscreen. */
class DynamicSigmaCard {
  private readonly build: () => Box | Text;

  constructor(build: () => Box | Text) {
    this.build = build;
  }

  render(width: number) {
    return this.build().render(width);
  }

  invalidate(): void {
    // MouseRegion requests the repaint after handling a click; this component
    // has no cached child to invalidate because `render` always rebuilds it.
  }
}

const renderSigmaCardMessage: PiMessageRenderer = (message, options, theme) => {
  try {
    const globalExpanded = options.expanded === true;
    cardExpansionState.syncGlobal(globalExpanded);
    const key = cardExpansionKey(message.customType, (message as { timestamp?: unknown }).timestamp);
    const configured = options.outputPad;
    const pad = typeof configured === "number" && Number.isFinite(configured) ? Math.max(0, Math.floor(configured)) : 0;
    const build = (): Box | Text => {
      try {
        const render = renderCard({
          customType: message.customType,
          content: message.content,
          details: message.details,
          expanded: cardExpansionState.effective(key),
        });
        if (render.mode !== "card") return new Text(render.text, 0, 0);
        const box = new Box(pad, 1, (text: string) => theme.bg("customMessageBg", text));
        for (const line of cardLines(render.card, render.expanded)) {
          box.addChild(new Text(line.tone === "plain" ? line.text : theme.fg(line.tone, line.text), 0, 0));
        }
        return box;
      } catch (error) {
        // Dynamic render is another exception boundary: a hostile message or
        // theme must degrade rather than escape Pi's later paint pass.
        reportSuppressed("result card dynamic renderer", error);
        try {
          return new Text(contentText(message.content), 0, 0);
        } catch {
          return new Text("", 0, 0);
        }
      }
    };
    // Only cards get an interactive wrapper; unknown custom messages retain
    // Pi's plain-text fallback and regular mode intentionally has no mouse UI.
    if (renderCard({ customType: message.customType, content: message.content, details: message.details, expanded: globalExpanded }).mode !== "card") {
      return build();
    }
    // Pi dispatches pointer events only in fullscreen mode. A regular TTY may
    // still carry MouseRegion safely—it receives no mouse events and ctrl+o
    // remains the fallback—while non-TTY output needs no interactive wrapper.
    if (process.stdout.isTTY !== true) return build();
    return new MouseRegion(new DynamicSigmaCard(build), (event) => {
      if (event.type !== "click" || event.button !== "left") return undefined;
      cardExpansionState.toggle(key);
      return { handled: true };
    });
  } catch (error) {
    reportSuppressed("result card renderer", error);
    try {
      // Degradation: the message's own text, unadorned — what pi showed before
      // the card existed. `renderCard` is total, so reaching pi with an
      // exception is not an option this guard covers alone.
      return new Text(contentText(message.content), 0, 0);
    } catch {
      // Nothing usable: `undefined` lets pi fall back to its default rendering.
      return undefined;
    }
  }
};

interface SpawnParams {
  role: SigmaRole;
  workspaceRoot?: string;
  authorizedPaths?: string[];
  model?: string;
}

interface SpawnContext {
  workspaceRoot: string;
  authorizedReadRoots?: string[];
  authorizedWriteRoots?: string[];
  model: string | undefined;
  /**
   * Which tier produced `model`: explicit argument, role pin, a declared
   * profile fallback (only possible when the pin was dropped), or parent
   * session. `"none"` when the plan is empty.
   */
  modelSource: ModelTierSource;
  /** Dispatch-time chain for the task record (Step 1: built and stored here; the runtime advance is Step 2). */
  modelPlan: ModelPlan;
  /**
   * Present when a role profile pin was dropped, or when the profile could not
   * be read at all. Must be shown, not swallowed.
   */
  modelNotice: string | undefined;
}

/**
 * Can this provider+model pair actually be called from the parent session right
 * now? Probes the registry, never the network: `pi` accepts an unknown model id
 * at launch and only fails on the first request (still exiting 0), so a pin has
 * to be vetted before the child is spawned. Any registry hiccup counts as
 * "unavailable", which degrades to the parent model plus a notice — dispatch
 * itself must never fail because of a pin.
 */
function isModelAvailable(ctx: ExtensionContext, provider: string, modelId: string): boolean {
  try {
    const model = ctx.modelRegistry.find(provider, modelId);
    return !!model && ctx.modelRegistry.hasConfiguredAuth(model);
  } catch {
    return false;
  }
}

/**
 * Can a *child* run on this provider at all?
 *
 * A provider an extension registered in this session exists only in this
 * process's memory: the child is launched with `--no-extensions`, and static
 * provider config is not carried across that boundary (design appendix B).
 * Handing such a provider to a child produces exactly the failure H3b and the
 * fallback design refuse to leave silent: the child starts, then dies on its
 * first request with a 401 while still exiting 0.
 *
 * So declared tiers on such a provider are dropped loudly at dispatch, and an
 * unprobeable registry counts as "not child-usable": a dropped tier degrades to
 * the next declared one, which beats a silent 401.
 */
function isChildUsableProvider(ctx: ExtensionContext, provider: string): { ok: boolean; reason?: string } {
  try {
    const registry = ctx.modelRegistry as typeof ctx.modelRegistry & {
      getRegisteredProviderConfig?: (providerName: string) => unknown;
      getRegisteredNativeProvider?: (providerName: string) => unknown;
    };
    const extensionRegistered = registry.getRegisteredProviderConfig?.(provider) !== undefined
      || registry.getRegisteredNativeProvider?.(provider) !== undefined;
    return extensionRegistered
      ? {
        ok: false,
        reason: `provider "${provider}" is registered by an extension in this session, and children load no extensions`
          + ` (extension-only config cannot reach a child — design appendix B)`,
      }
      : { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `provider "${provider}" could not be probed for child usability (${error instanceof Error ? error.message : String(error)})`,
    };
  }
}

async function resolveSpawnContext(ctx: ExtensionContext, params: SpawnParams, signal?: AbortSignal): Promise<SpawnContext> {
  const workspaceRoot = params.role === "fixer"
    ? resolveWorkspaceRoot(params.workspaceRoot, ctx.cwd)
    : params.workspaceRoot?.trim()
      ? resolveAccessRoot(params.workspaceRoot, ctx.cwd)
      : resolveDefaultAccessRoot(ctx.cwd);
  const authorizedReadRoots = await authorizeChildPaths(ctx, workspaceRoot, params.authorizedPaths ?? [], params.role === "fixer" ? "read/write" : "read", signal);
  const authorizedWriteRoots = params.role === "fixer"
    ? resolveAuthorizedRoots(ctx.cwd, workspaceRoot, params.authorizedPaths ?? [])
    : undefined;
  const parentModel = ctx.model ? `${(ctx.model as any).provider}/${(ctx.model as any).id}` : undefined;
  // Read every tier here, high to low: explicit `model` argument > this
  // session's temporary override > the persistent defaults > parent. The
  // temporary snapshot is a pi session entry, not the settings file, so it
  // needs no reload and never leaks across sessions/fork. The model has to be
  // decided before the task record is built, so a value plus the next spawn is
  // enough to apply it.
  const profile = loadRoleProfile(params.role);
  // The persistent role overrides live in the settings document; read it
  // through the same loader the panel uses, so there is one validator for one
  // file. The session snapshot is read from the current session's entries.
  const roleConfig = loadSettings();
  const sessionRoles = readSessionRoleOverrides(ctx.sessionManager);
  // Explicit requests bypass unused role tiers (including their probes and
  // degradation notices), but settings migration warnings remain applicable.
  const rolePin = params.model?.trim() ? undefined : resolveRolePin({
    defaults: roleConfig.settings.roles[params.role],
    session: sessionRoles[params.role],
    vet: (ref) => vetModelReference(ref, (provider, modelId) => isModelAvailable(ctx, provider, modelId)),
    parent: parentModel,
  });
  // Plain parent inheritance is NOT a configured pin: keep the chain's parent
  // source, probe policy and ordering. A thinking-only override still needs a
  // pin to attach its effort to the parent model.
  const configuredPin = rolePin?.modelSource === "parent" && rolePin.thinkingSource === "model"
    ? undefined
    : rolePin?.pin;
  // Step 1 of the fallback chain (design §6): resolve the whole plan at
  // dispatch and hand it to the manager for the record. The runtime advance
  // (reading `plan.index`) is Step 2 and deliberately absent here.
  const budget = modelFallbackBudget();
  const resolution = resolveModelPlan({
    requested: params.model,
    pinned: configuredPin,
    fallbacks: profile.modelFallbacks,
    parent: parentModel,
    maxFallbacks: budget.cap,
    isAvailable: (provider, modelId) => isModelAvailable(ctx, provider, modelId),
    isChildUsable: (provider) => isChildUsableProvider(ctx, provider),
  });
  const plan = resolution.plan;
  const model = plan.tiers[0]?.model;
  // Every independent degradation is surfaced, in order: applicable config
  // warnings, a dropped override, chain tiers the plan read and then dropped,
  // a profile file it never saw, and a fallback budget the file clamped.
  // The plan only reports tiers it dropped; a profile it never saw looks to it
  // exactly like a role that declares no fallbacks, so it is reported here.
  const notices = [
    ...roleConfig.warnings
      .filter((warning) => warning.role === undefined || warning.role === params.role)
      .map((warning) => warning.message),
    rolePin?.notice,
    resolution.notice,
    profileFallbackNotice(params.role, profile, model),
    budget.notice,
  ].filter((notice): notice is string => !!notice);
  return {
    workspaceRoot,
    authorizedReadRoots,
    authorizedWriteRoots,
    model,
    modelSource: plan.tiers[0]?.source ?? "none",
    modelNotice: notices.length > 0 ? notices.join("\n") : undefined,
    modelPlan: plan,
  };
}

interface RuntimeEntry {
  key: string;
  manager: TaskManager;
  store: StateStore;
  blockedNotifier: BlockedWaitNotifier;
  // Process-local accepted sends plus receipts restored from session history.
  // Accepted sends alone are not durable acknowledgements across a restart.
  delivered: Set<string>;
}

export default function registerPiSigma(pi: ExtensionAPI): void {
  // Explicitly prevent the parent toolkit from being registered in a child.
  // Child roles are loaded with --no-extensions and receive only their narrow
  // role extension. This guard also protects accidental direct loading.
  if (process.env.PI_SIGMA_CHILD === "1") return;
  const buildTasks = registerBuildTasks(pi);
  const jobTasks = registerBuildTasks(pi, undefined, "job");

  // Queue cleanup at extension registration rather than waiting for a future
  // child dispatch. The request is deferred, unref'ed and failure-contained.
  initializeChildTabReaping();

  installAutoName(pi);

  // H2: both pushes share one card renderer; the custom type selects the family
  // inside `renderCard`, so an unknown type still degrades to plain text.
  pi.registerMessageRenderer(RESULT_CUSTOM_TYPE, renderSigmaCardMessage);
  pi.registerMessageRenderer(STALLED_CUSTOM_TYPE, renderSigmaCardMessage);
  pi.registerMessageRenderer(INTERRUPTED_CUSTOM_TYPE, renderSigmaCardMessage);

  const runtimes = hostState(`runtimes:${import.meta.dirname}`, () => new Map<string, RuntimeEntry>());
  const attachedPushes = new Set<string>();
  const restoredDeliveries = new WeakSet<RuntimeEntry>();
  /**
   * The session the *user* is currently in. Terminal results are only pushed
   * when it still matches the spawning session; `pi.sendMessage` targets the
   * active session, so an unnoticed session switch would deliver into the wrong
   * conversation.
   */
  let activeSessionFile: string | undefined;
  let activePi: ExtensionAPI | undefined = pi;
  let searchSession = new AbortController();
  let exaRestToolRegistered = false;
  const pushPolicy = hostState(`push-policy:${import.meta.dirname}`, () => new ParentPushPolicy());
  const persistParentStop = (ctx: ExtensionContext, stopped: boolean): void => {
    try {
      const ownerSessionId = ctx.sessionManager.getSessionId();
      if (ownerSessionId) activePi?.appendEntry(PARENT_STOP_CUSTOM_TYPE, { version: 1, ownerSessionId, stopped });
    } catch (error) { reportSuppressed("parent stop-state persistence", error); }
  };

  type PiMessagePayload = Parameters<ExtensionAPI["sendMessage"]>;

  /**
   * P0 (Plan B): the API captured at registration goes stale after a session
   * replacement or reload; calling `sendMessage` on it then throws — and from
   * a timer callback that used to take the whole pi process down via
   * uncaughtException. Every parent push goes through here: skip while
   * retired, retire on the first stale failure, and never let a delivery
   * failure (sync throw or rejected promise) escape. Same contract as the
   * comment at `pushTerminalResult`: the Job Board still holds the report.
   */
  const markPushDeliveryDead = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    if (/stale/i.test(message)) {
      activePi = undefined;
      try {
        console.error(`[pi-sigma] parent push disabled until the next session starts: ${message}`);
      } catch {
        // Reporting must never become the crash itself.
      }
    }
  };

  const deliverPiMessage = async (...args: PiMessagePayload): Promise<boolean> => {
    const api = activePi;
    if (!api) return false;
    try {
      await api.sendMessage(...args);
      return true;
    } catch (error) {
      markPushDeliveryDead(error);
      return false;
    }
  };

  /**
   * P2 item 3: the two suppression branches that strand a report on the Job
   * Board (a terminal push or a stalled observation whose parent session was
   * switched away from) each raise exactly one desktop notice per (kind,
   * taskId). Reconciliation — the parent consuming the report through
   * `subagent_status` — is the designed delivery path and stays silent.
   *
   * `Herdr` is a stateless CLI facade, so constructing it per attempt follows
   * the pane-runner convention (`paneChildTabExists` / `focusChildTab`); every
   * failure inside — herdr unavailable, socket error — is contained by the
   * notifier itself and never reaches the push main path.
   */
  const pushNotifier = new SuppressedPushNotifier((title, body, sound) => {
    void new Herdr(detectContext()).notifyAsync(title, body, sound);
  });

  /**
   * H5 (DESIGN-v2 §9): the same bystander shape for the *waiting* channel — one
   * desktop notice per due beat, budgeted per episode (immediate, then every
   * `notifications.blockedRepeatMs`, silent after `notifications.blockedNotifyLimit`).
   * The rhythm (and its release) lives in `BlockedWaitNotifier`; this file only
   * owns the herdr transport. Each runtime gets its own notifier inside
   * `getRuntime`, synced to that manager's authoritative active set — see the
   * `onBlockedEpisodesChanged` option there. `Herdr` stays a per-attempt
   * stateless facade and every failure is contained inside the notifier, never
   * in the supervision tick.
   */
  const getRuntime = (ctx: ExtensionContext | ExtensionCommandContext): RuntimeEntry | undefined => {
    const parent = ctx.sessionManager.getSessionFile();
    if (!parent) return undefined;
    const key = resolve(parent);
    const existing = runtimes.get(key);
    if (!existing && parentStoppedFromSession(ctx.sessionManager)) pushPolicy.stopParent(key);
    // H5: one notifier per runtime (per parent session), so a session's waits
    // can never borrow another session's budget and finishing one session's wait
    // releases only its own ledger. Built *before* the manager: the manager's
    // constructor publishes the authoritative active-episode set through
    // `onBlockedEpisodesChanged` below, which must find a live notifier.
    const blockedNotifier = existing?.blockedNotifier ?? new BlockedWaitNotifier((title, body, sound) => {
      void new Herdr(detectContext()).notifyAsync(title, body, sound);
    });
    const store = existing?.store ?? new StateStore(ctx.cwd);
    const options: ConstructorParameters<typeof TaskManager>[0] = {
      parentSessionPath: key,
      parentCwd: ctx.cwd,
      sessionDir: ctx.sessionManager.getSessionDir(),
      store,
      runChild: runPaneChild,
      onBlockedEpisodesChanged: (episodes) => blockedNotifier.retainEpisodes(episodes),
      // P1 (stalled liveness gate): a stall is a report about a *live* child.
      // A child we can prove is already gone must not raise a ghost marker —
      // the runner's own exit detection / wall-clock path terminalizes it.
      // "Cannot tell" (herdr unavailable, socket error, unknown tab) is
      // `undefined` and keeps the pure time+transcript judgment.
      isChildAlive: (task) => paneChildTabExists(task.role, task.taskId),
      // F1: report a degrading child once per episode and change nothing else.
      // This stalled path never cancels, interrupts, or closes a tab. A parent
      // may separately choose the explicit subagent_interrupt action below.
      onActivityStalled: (task, info) => {
        const count = stalledPushes.get(task.taskId) ?? 0;
        // Resolved per event: these are hot toggles, not registration-time pins.
        if (!stalledPushEnabled() || count >= stalledPushLimit()) return;
        stalledPushes.set(task.taskId, count + 1);
        // Same session guard as the terminal push: never wake a conversation
        // the child was not dispatched from. The observation stays on the
        // board; one desktop notice points there (P2 item 3).
        if (activeSessionFile && resolve(activeSessionFile) !== key) {
          pushNotifier.notifySuppressed({ kind: "stalled", role: task.role, taskId: task.taskId });
          return;
        }
        deliverPiMessage(
          {
            customType: STALLED_CUSTOM_TYPE,
            content:
              `Pi Sigma ${task.role} ${task.taskId} is reporting no activity for ${info.idleSeconds}s `
              + `(idle threshold ${info.thresholdSeconds}s). It is still running and has NOT been cancelled.\n\n`
              + `Last phase before going quiet: ${task.phaseBeforeStall ?? task.currentPhase ?? "unknown"}\n\n`
              + `Decide with this, not by guessing: watch it with /live ${task.taskId.slice(0, 8)}, ask it what it is waiting for `
              + `with subagent_message, use subagent_interrupt with a redirect asking it to report its current state to stop a working turn, `
              + `or cancel it with x in /live. A long single model round-trip or one long-running command `
              + `also looks like this, so treat it as a prompt to look, not as a failure.`,
            display: true,
            details: {
              taskId: task.taskId,
              role: task.role,
              title: task.taskTitle,
              status: task.status,
              stalled: true,
              idleSeconds: info.idleSeconds,
              thresholdSeconds: info.thresholdSeconds,
              sessionPath: task.childSessionPath,
              parentSessionPath: task.parentSessionPath,
            },
          },
          pushPolicy.deliveryOptions(key, task.taskId, "stalled"),
        );
      },
      onChildInterrupted: (task, info) => {
        pushPolicy.interruptChild(task.taskId);
        if (!interruptPushEnabled()) return;
        if (activeSessionFile && resolve(activeSessionFile) !== key) {
          pushNotifier.notifySuppressed({ kind: "interrupt", role: task.role, taskId: task.taskId, episodeKey: info.at });
          return;
        }
        const origin = info.attributedTo === "this-call"
          ? "the parent's explicit subagent_interrupt call"
          : "an aborted transcript record (for example, ESC pressed in the child tab)";
        deliverPiMessage(
          {
            customType: INTERRUPTED_CUSTOM_TYPE,
            content:
              `Pi Sigma ${task.role} ${task.taskId.slice(0, 8)} was interrupted by ${origin}. `
              + `The task is still running but the child is stopped at its prompt with nobody driving it.\n\n`
              + `Wait for explicit user direction before continuing this child with subagent_message ${task.taskId.slice(0, 8)}. `
              + `This notification must not restart the stopped work. Do not send a mere OK/acknowledgement: it can be mistaken for the final report. `
              + `If the interrupted pane closes without a new final report, the task is cancelled and will not be retried.`,
            display: true,
            details: { taskId: task.taskId, role: task.role, title: task.taskTitle, status: task.status, interruptedAt: info.at, attributedTo: info.attributedTo },
          },
          pushPolicy.deliveryOptions(key, task.taskId, "interrupted"),
        );
      },
      // H5: a child published a "waiting for a human" label. This reporting
      // path only reports: no cancel, interrupt, answer, tab close, or status
      // change. The separate explicit interrupt action rejects blocked panes —
      // `blocked` is a marker on the record exactly like `stalled`, and
      // the human in the child's tab is the only thing that can end the wait.
      // Called both when the wait is raised (immediate first notice) and on the
      // supervision tick (the repeats); the notifier's budget decides which of
      // those calls actually reaches the desktop.
      onBlockedWaiting: (task, info) => {
        if (task.blockedSince === undefined) return;
        blockedNotifier.notifyWaiting({
          role: task.role,
          taskId: task.taskId,
          kind: task.blockedKind,
          detail: task.blockedDetail,
          blockedSince: task.blockedSince,
          waitingSeconds: info.waitingSeconds,
        });
      },
    };
    const manager = existing?.manager ?? new TaskManager(options);
    if (existing) manager.rebind(options);
    const entry = existing ?? { key, manager, store, blockedNotifier, delivered: new Set<string>() } satisfies RuntimeEntry;
    runtimes.set(key, entry);
    // Rehydrate before attaching any terminal callbacks. Do this once per
    // runtime in each extension generation, not on every tool/board read.
    if (!restoredDeliveries.has(entry)) {
      try {
        for (const round of deliveredReportRounds(ctx.sessionManager.getEntries(), key)) entry.delivered.add(round);
        restoredDeliveries.add(entry);
      } catch (error) { reportSuppressed("result delivery receipt recovery", error); }
    }
    // Register after the extension finishes initialization (getRuntime is also
    // called from tools). Reattachment does not create any child or attempt.
    queueMicrotask(() => {
      if (!activePi) return;
      for (const task of manager.list()) {
        if (task.reconciled !== true) pushTerminalResult(entry, task.taskId);
      }
    });
    return entry;
  };

  /**
   * F1 (DESIGN-v2 §15): how many times one task's silence has already been
   * pushed into the parent session. A stall is a heuristic, so it gets a small
   * budget rather than a repeating turn; the marker itself stays on the record
   * and the Job Board for the whole episode. `notifications.stalledPush=0` turns the
   * wake-up off entirely and leaves the observation as pure board state.
   */
  const stalledPushes = new Map<string, number>();

  /**
   * Push a terminal report back into the parent session (DESIGN-v2 §0 decision 6).
   * The parent does not have to poll, collect, or remember anything: herdr tells
   * us the child settled, and this wakes the parent turn with the report.
   */
  const pushTerminalResult = (runtime: RuntimeEntry, taskId: string): void => {
    const spawnedIn = runtime.key;
    const task = runtime.manager.get(taskId);
    if (!task || task.reconciled === true) return;
    const roundKey = reportRoundKey(taskId, task.reviveCount);
    const subscriptionKey = `${spawnedIn}:${roundKey}`;
    if (attachedPushes.has(subscriptionKey) || runtime.delivered.has(roundKey)) return;
    attachedPushes.add(subscriptionKey);
    void runtime.manager
      .awaitTerminal(taskId, new AbortController().signal)
      .then(async (result) => {
        if (!result) return;
        // A status/collect call may consume this round while we await it. Use
        // the manager's persisted, per-round state, not a task-id-only latch
        // that can swallow the next resume or disappear on /reload.
        if (result.task.reconciled === true || runtime.delivered.has(roundKey)
          || reportRoundKey(taskId, result.task.reviveCount) !== roundKey) return;
        if (activeSessionFile && resolve(activeSessionFile) !== spawnedIn) {
          // The session changed under us. Leave the report unreconciled on the
          // board; `subagent_status` still delivers it on demand. The user gets
          // exactly one desktop notice pointing there (P2 item 3).
          pushNotifier.notifySuppressed({ kind: "terminal", role: result.task.role, taskId });
          return;
        }
        const task = result.task;
        // Step 2 observability (design §12.2): every recorded tier advance is
        // stated once, above the report body, so a pushed report says which
        // model it actually ran on and why the switch happened. A task without
        // advances gets no such line — the body stays byte-for-byte today's.
        const fallbackLines = (task.modelAdvances ?? []).map((advance) => {
          const plan = task.modelPlan;
          const fromIndex = plan?.tiers.findIndex((tier) => tier.model === advance.from) ?? -1;
          const toIndex = plan?.tiers.findIndex((tier) => tier.model === advance.to) ?? -1;
          const from = fromIndex >= 0 ? `tier ${fromIndex + 1} ${advance.from}` : advance.from;
          const to = toIndex >= 0 ? `tier ${toIndex + 1} ${advance.to}` : advance.to;
          return `[model fallback] ${advance.reason} — ${from} → ${to}`;
        });
        // Per-attempt, not per-task: a resumed child must not report the idle
        // time between its two rounds as if it had been working (measured: a
        // ~30s continuation pushed as `completed (51m01s)`).
        const seconds = attemptDurationSeconds(task);
        const report = result.report || task.error || "(no report)";
        const envelope = buildResultEnvelope({
          kind: "result",
          taskId: task.taskId,
          role: task.role,
          title: task.taskTitle,
          status: task.status,
          selfReport: task.attempts.at(-1)?.attemptId !== task.revivedFrom?.attemptId
            ? task.attempts.at(-1)?.selfReport
            : undefined,
          report,
          elapsedSeconds: seconds,
          model: task.model,
          attemptNumber: task.attemptNumber,
          reviveCount: task.reviveCount,
          fallbackLines,
          error: task.error,
          transcriptPath: task.childSessionPath,
          reportPath: task.reportPath,
          actions: task.status === "completed" ? [] : ["inspect with subagent_status", "inspect child with /live"],
        });
        const delivered = await deliverPiMessage(
          {
            customType: RESULT_CUSTOM_TYPE,
            content: formatReportEnvelope(envelope),
            display: true,
            // The card details are a projection of the same envelope, so the
            // task's facts are written once. `parentSessionPath` has no
            // envelope field and is the one explicit extra.
            details: reportCardDetailsFromEnvelope(envelope, { parentSessionPath: task.parentSessionPath }),
          },
          pushPolicy.deliveryOptions(spawnedIn, taskId, task.status === "cancelled" ? "cancelled" : task.status === "failed" ? "failed" : "result"),
        );
        // Suppress another send in this process, including a warm /reload.
        // After a cold start only a landed sigma_result can restore this key.
        if (delivered) runtime.delivered.add(roundKey);
      })
      .catch(() => {
        // A failed push must never surface as an unhandled rejection; the board
        // still holds the terminal report for `subagent_status`.
      }).finally(() => attachedPushes.delete(subscriptionKey));
  };

  const openPicker = async (
    ctx: ExtensionCommandContext,
    options: { enablePins?: boolean } = {},
  ): Promise<void> => {
    const runtime = getRuntime(ctx);
    if (!runtime) {
      ctx.ui.notify("Pi Sigma sessions require a persisted parent session", "warning");
      return;
    }
    await openSessionPicker(ctx, runtime.manager, options);
  };

  const compatibilityInstalled = installSessionCompatibility(openPicker);

  pi.registerTool({
    name: "subagent",
    label: "Pi Sigma Subagent",
    description:
      "Delegate one task to a Pi Sigma child. The call always returns immediately — there is no blocking mode: the child's complete report is delivered back to you automatically as a steer message when it settles. Wanting the report in order to answer the user is not a reason to hold this turn; end the turn and the push wakes you.",
    promptSnippet: "Delegate a complete research or implementation task to a bounded Pi Sigma child",
    promptGuidelines: [
      "Choose the role explicitly: explorer for read-only local inspection, librarian for web research, fixer for authorized file changes.",
      "The child returns a complete report. Do not ask for a short summary when delegation is needed.",
      "Pi Sigma permits only one child level and at most three active children; additional tasks wait in a queue.",
      "For fixer, pass an explicit workspaceRoot. A workspace that resolves to the home directory or the filesystem root is rejected. On resume, do not pass workspaceRoot: the task keeps its original workspace, and any value passed is ignored.",
      "Fixer children have a restricted `run` tool (npm test, repo probe/verify scripts, read-only git, herdr reads) — ask for raw command output in the brief, and treat any claim without pasted output as unverified.",
      "Child local reads are restricted to workspace and /tmp; additional paths require visible authorization.",
      "A spawn never blocks, so it is always followed by either your own next independent step or the end of your turn. The harness wakes you with the report: never write sleep/tail/polling loops, and never call subagent_status just to check progress.",
      "Never invent, assume, or restate a child result before it has been delivered to you.",
      "Inside herdr, each child runs as a real pi session in its own tab; the user can watch or steer it there, and /live jumps to it.",
      "Never reissue an unchanged task to the same role after a rejection; change its scope, evidence, role, or permissions.",
      "An identical unreconciled terminal task is suppressed by default; set allowDuplicate only for an intentional clean rerun after an external failure is fixed.",
      "Use subagent_status to inspect the Job Board, to read one terminal report, or to harvest every report that is already due (collect). It never waits for anything.",
      "Use subagent_message for corrections to an active child instead of cancelling and redispatching it.",
      "Use subagent with resume only for a failed, cancelled, orphaned, or completed task whose preserved child session should continue; the same role must be passed.",
      "A resumed task keeps the model it was created with; when the failure was a provider or quota rejection, pass `model` together with resume to move the preserved session onto a working model.",
      "For new tasks, explicit `model` wins; otherwise model and thinking resolve independently from this parent session's temporary role settings, then persistent role defaults, then the parent model/model default. Configure roles with /pi-sigma. Temporary settings apply to subsequent new tasks, not existing tasks or their retries; resume keeps its retained model unless `model` is explicit. An unusable configured model falls back with a notice. Role profiles still supply tools, instructions and model fallbacks; unreadable profiles also produce a notice.",
    ],
    executionMode: "parallel",
    parameters: Type.Object({
      role: Type.Union(ROLES.map((role) => Type.Literal(role))),
      task: Type.String({ description: "The complete task for the child" }),
      title: Type.Optional(Type.String({ description: "Deterministic display title; otherwise derived from task" })),
      timeoutSeconds: Type.Optional(Type.Number({ description: "Child wall-clock timeout, default 1800 seconds — the only timeout backstop" })),
      model: Type.Optional(Type.String({ description: "Optional provider/model[:thinking] or model id override, forwarded verbatim. For a new task it wins over session role overrides, persistent role defaults and parent/model defaults. On resume only this explicit value replaces the retained task model; role settings are not reapplied, so an interrupted session can be moved onto a working model." })),
      workspaceRoot: Type.Optional(Type.String({ description: "Child read/write root. Fixer must pass this explicitly (a value that resolves to `$HOME` or the filesystem root `/` is rejected). Other roles default to the parent cwd. Not applicable on resume: the preserved task keeps its original workspace, and a value passed with `resume` is ignored (reported in the result)." })),
      authorizedPaths: Type.Optional(Type.Array(Type.String(), { description: "Additional local read roots, or fixer write roots, requiring visible authorization" })),
      allowDuplicate: Type.Optional(Type.Boolean({ description: "Explicitly bypass duplicate suppression for an intentional clean rerun" })),
      resume: Type.Optional(Type.String({ minLength: 1, description: "Task id or unambiguous prefix of a settled task to continue in its preserved child session (E6). `task` then becomes the new requirement for that child." })),
    }),
    // `signal` still matters (it aborts a resume attempt); `onUpdate` does not:
    // dispatch returns immediately, so there is no progress to stream.
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      if (!runtime) {
        return {
          content: [{ type: "text", text: "Pi Sigma cannot create a child from an in-memory parent session. Start a persisted session first." }],
          details: { status: "failed", reason: "parent session is not persisted" },
        };
      }

      // The pane backend (a real pi session in its own herdr tab) is the only
      // backend. Without a herdr environment dispatch is refused outright —
      // never a silent fallback to a headless runner.
      const dispatchBlocker = await subagentDispatchBlocker(signal);
      if (dispatchBlocker) {
        return {
          content: [{ type: "text", text: `Pi Sigma subagent dispatch rejected: ${dispatchBlocker}` }],
          details: { status: "failed", reason: dispatchBlocker },
        };
      }

      // Search uses the parent's standard permission pipeline, regardless of
      // backend. The per-attempt grant carries each child's search signal.
      const backends = params.role === "librarian" ? currentSettings().librarian.searchBackends : undefined;
      if (backends?.includes(EXA_REST_BACKEND) && !exaRestToolRegistered
        && !pi.getAllTools().some(({ name }) => name === EXA_REST_TOOL_NAME)) {
        registerExaRestSearchTool(pi, () => currentSettings().librarian.searchBackends.includes(EXA_REST_BACKEND));
        exaRestToolRegistered = true;
      }
      const webSearch = backends ? createLibrarianSearchDispatch(pi, ctx, backends, searchSession.signal) : undefined;

      // Resume: continue a settled task in its preserved child session. Same
      // push discipline as a fresh spawn, so a resume never holds the turn open.
      //
      // Resolved *before* `resolveSpawnContext` on purpose: a resume keeps the
      // preserved task's original workspace and permission roots, so it must not
      // demand a workspaceRoot, must not raise the child-path authorization
      // dialog, and must not run the $HOME/filesystem-root rejection against a
      // value it never uses. (Before this move `spawnContext` was computed ahead
      // of this branch and consumed only by the fresh-spawn leg below.)
      if (params.resume) {
        const target = runtime.manager.resolveTask(params.resume);
        if (!target) {
          return {
            content: [{ type: "text", text: `Pi Sigma resume target not found: ${params.resume}` }],
            details: { status: "failed", reason: "unknown task id" },
          };
        }
        // D17 is closed on the pane backend as of `node scripts/verify-pane-resume.ts`
        // (PASS: same transcript continued in place, session id preserved, exactly
        // two user messages for two turns). It used to be refused here because a
        // resumed attempt forked a second transcript and silently re-ran the
        // original task — that was the `--session-id` launch. Since D21's fix the
        // child is launched by transcript path, so continuation is real.
        // Re-run that script before trusting resume again after touching the
        // startup, delivery or revive paths.
        if (target.role !== params.role) {
          return {
            content: [
              {
                type: "text",
                text: `Task ${target.taskId} is a ${target.role} session; pass role "${target.role}" to resume it.`,
              },
            ],
            details: { status: "failed", reason: "role mismatch", taskRole: target.role },
          };
        }
        const resumeSignal = signal ?? new AbortController().signal;
        // The override is applied by `revive` onto the task record; the effective
        // model is what the next attempt actually runs on, and re-anchoring the
        // chain (design §7) must key off *that* model, never the one replaced.
        const resumeModel = params.model?.trim() || undefined;
        const effectiveModel = resumeModel ?? target.model;
        const { completion: continuing } = runtime.manager.startRevive(
          {
            taskId: target.taskId,
            message: params.task,
            timeoutSeconds: params.timeoutSeconds,
            model: resumeModel,
          },
          resumeSignal,
          {
            webSearch,
            onUpdate: (task, update) => {
              ctx.ui.setStatus("pi-sigma", `${task.status} · resumed ${task.role} · ${update.phase} · /live`);
            },
          },
        );
        if (target.status === "queued" || target.status === "running" || target.status === "starting") pushPolicy.continueChild(target.taskId);
        pushTerminalResult(runtime, target.taskId);
        void continuing.catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          const quotaHint = looksLikeProviderQuotaError(message)
            ? " This looks like a provider or quota rejection — pass `model` with the resume to carry the session on a working model."
            : "";
          ctx.ui.notify(`Pi Sigma resume ${target.taskId} failed: ${message}${quotaHint}`, "warning");
        });
        return {
          content: [
            {
              type: "text",
              text:
                `Resuming ${target.role} task ${target.taskId} in its preserved session`
                + `${target.childSessionPath ? ` (${target.childSessionPath})` : ""}. `
                + `${resumeModel && resumeModel !== target.model ? `Its model override is applied: ${target.model ?? "<session default>"} -> ${resumeModel}. ` : ""}`
                + `Its report will be delivered when it settles; do not poll for it.`
                + (params.workspaceRoot?.trim()
                  ? `\n\nworkspaceRoot is ignored on resume: task ${target.taskId} keeps its original workspace ${target.workspaceRoot ?? "<unrecorded>"}; dispatch a new task to change it.`
                  : "")
                + (removedFlag(params, "wait") ? `\n\n${REMOVED_WAIT_NOTICE}` : ""),
            },
          ],
          details: {
            ...taskDetails(runtime.manager.get(target.taskId) ?? target),
            delivery: "push",
            resumed: true,
          },
        };
      }

      // Fresh-spawn leg only: resolve the workspace, permission roots, and model
      // plan. `resolveSpawnContext` is deliberately still called here (its exact
      // call shape is pinned by source-inventory tests); the resume leg above
      // returned before reaching it.
      let spawnContext: SpawnContext;
      try {
        spawnContext = await resolveSpawnContext(ctx, params, signal);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Pi Sigma child request rejected: ${message}` }],
          details: { status: "cancelled", reason: message },
        };
      }

      const request = {
        role: params.role,
        task: params.task,
        title: params.title,
        timeoutSeconds: params.timeoutSeconds,
        model: spawnContext.model,
        modelPlan: spawnContext.modelPlan,
        workspaceRoot: spawnContext.workspaceRoot,
        authorizedPaths: params.authorizedPaths ?? [],
        allowDuplicate: params.allowDuplicate,
      };
      const permissionOptions = {
        allowedReadRoots: spawnContext.authorizedReadRoots,
        allowedWriteRoots: spawnContext.authorizedWriteRoots,
        webSearch,
      };

      // The only dispatch path: fire-and-forget with automatic push delivery.
      // There is deliberately no blocking mode — see docs/MAINTENANCE.md §1.2.
      const spawned = runtime.manager.spawn(request, permissionOptions);
      if (spawned.duplicateSuppressed) {
        return {
          content: [
            {
              type: "text",
              text: `Duplicate of unreconciled task ${spawned.task.taskId}; its report is already on the board. Read it with subagent_status, or pass allowDuplicate for a clean rerun.`,
            },
          ],
          details: taskDetails(spawned.task, { duplicateSuppressed: true }),
        };
      }
      pushTerminalResult(runtime, spawned.task.taskId);
      return {
        content: [
          {
            type: "text",
            text:
              `Spawned ${params.role} child ${spawned.task.taskId} on model ${spawned.task.model ?? "<pi default>"}. `
              + `It runs in the background and its complete report will be delivered to you automatically `
              + `when it settles. Do not poll for it; either end your turn or do other independent work.`
              + (removedFlag(params, "wait") ? `\n\n${REMOVED_WAIT_NOTICE}` : "")
              + (spawnContext.modelPlan.tiers.length > 1
                ? ` Model chain: tier 1/${spawnContext.modelPlan.tiers.length}; fallbacks: ${spawnContext.modelPlan.tiers.slice(1).map((tier) => tier.declared).join(" -> ")}.`
                : "")
              + (spawnContext.modelNotice ? `\n\n${spawnContext.modelNotice}` : ""),
          },
        ],
        details: { ...taskDetails(spawned.task), delivery: "push", modelSource: spawnContext.modelSource },
      };
    },
  });

  pi.registerTool({
    name: "subagent_status",
    label: "Pi Sigma Status",
    description:
      "Inspect Pi Sigma state without creating a child: the Job Board (no arguments), one task (taskId), a terminal report (includeReport), or a non-blocking harvest of every report that is already due (collect). Nothing in this tool ever waits for a child.",
    promptSnippet: "Inspect the Job Board, read one report, or harvest the reports that are already due",
    promptGuidelines: [
      "Use subagent_status without taskId for the active, queued, and unreconciled Job Board.",
      "Use subagent_status with taskId for metadata only; add includeReport: true only when you intend to consume and reconcile that terminal report.",
      "Use collect to harvest every report that is already due in one call: an id list, or omit it for all of them. It returns immediately and never waits; tasks still running are listed rather than blocked on, and their reports are pushed to you when they settle.",
      "Reading a report through this tool consumes it, so the automatic push will not repeat it back to you.",
    ],
    executionMode: "parallel",
    parameters: Type.Object({
      taskId: Type.Optional(Type.String({ description: "Exact task id or an unambiguous id prefix; omit for the Job Board" })),
      includeReport: Type.Optional(Type.Boolean({ description: "Return the task report and mark a terminal task reconciled; requires taskId" })),
      collect: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Non-blocking harvest: return the reports of these tasks that are already terminal and list the ones still running. Omit or pass an empty array for every task whose report is due" })),
    }),
    // No `signal` and no `onUpdate`: this tool cannot block, so there is
    // nothing to cancel and nothing to stream progress for.
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      // Job Board reads are a frequent, natural cleanup opportunity. This only
      // queues work when the process-wide throttle has elapsed.
      requestDeadChildTabSweep();
      const runtime = getRuntime(ctx);
      if (!runtime) {
        return {
          content: [{ type: "text", text: "Pi Sigma status requires a persisted parent session." }],
          details: { status: "failed", reason: "parent session is not persisted" },
        };
      }
      // Non-blocking harvest: the pull-side half of delivery. It reads whatever
      // is terminal *now* and names what is still running. There is no `await`
      // here on purpose — a model-facing wait freezes the parent's turn, which
      // is the one thing this surface must never do (docs/MAINTENANCE.md §1.2: the parent's
      // turn is the only channel to the human, and ESC — the human's only
      // remedy for a frozen turn — used to cancel the child outright).
      const requestedIds = params.collect ?? legacyWaitFor(params);
      if (requestedIds) {
        if (params.taskId) {
          return {
            content: [{ type: "text", text: "Pi Sigma status request rejected: collect cannot be combined with taskId." }],
            details: { status: "failed", reason: "collect and taskId are exclusive" },
          };
        }
        const resolvedIds = requestedIds
          .map((id) => runtime.manager.resolveTask(id)?.taskId)
          .filter((id): id is string => Boolean(id));
        if (requestedIds.length > 0 && resolvedIds.length === 0) {
          return {
            content: [{ type: "text", text: `Pi Sigma harvest matched no task for: ${requestedIds.join(", ")}. Call subagent_status without arguments for the Job Board.` }],
            details: { status: "failed", reason: "no task matched" },
          };
        }
        let result: HarvestResult;
        try {
          // `undefined` = every task still running, plus every terminal report
          // the parent has not consumed yet. An empty array means the same.
          result = runtime.manager.harvest(resolvedIds.length > 0 ? resolvedIds : undefined);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text", text: `Pi Sigma harvest failed: ${message}` }],
            details: { status: "failed", reason: message },
          };
        }
        // harvest reconciles only reports actually returned by this snapshot;
        // terminal push callbacks consult that same per-round state.
        const parts = ["# Pi Sigma reports", ""];
        if (params.collect === undefined) {
          parts.push("`waitFor` was renamed to `collect` and no longer blocks; this is an immediate snapshot.", "");
        }
        if (result.items.length === 0) parts.push("No terminal tasks were collected.", "");
        for (const item of result.items) {
          parts.push(`## ${item.taskId} · ${item.status} · ${item.role} · ${item.title}`, "");
          parts.push(formatReportEnvelope(buildResultEnvelope({
            kind: "result",
            taskId: item.taskId,
            role: item.role,
            title: item.title,
            status: item.status,
            selfReport: item.selfReport,
            report: item.report,
            missingReport: "(no report artifact)",
            error: item.error,
            actions: item.status === "completed" ? [] : ["inspect with subagent_status", "inspect with /live"],
          })), "");
        }
        if (result.unfinished.length > 0) {
          parts.push("## Still running", "");
          parts.push(
            `collect never waits, so task(s) ${result.unfinished.join(", ")} were not collected. They are still active and were NOT cancelled; each report is pushed to you automatically when it settles.`,
            "",
          );
        }
        return { content: [{ type: "text", text: parts.join("\n") }], details: result };
      }
      if (!params.taskId) {
        if (params.includeReport) {
          return {
            content: [{ type: "text", text: "Pi Sigma status request rejected: includeReport requires taskId." }],
            details: { status: "failed", reason: "includeReport requires taskId" },
          };
        }
        const board = runtime.manager.board();
        return {
          content: [{ type: "text", text: formatBoard(board) }],
          details: board,
        };
      }
      try {
        const status = runtime.manager.status(params.taskId, params.includeReport === true);
        return {
          content: [{ type: "text", text: formatStatus(status) }],
          details: status,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Pi Sigma status request rejected: ${message}` }],
          details: { status: "failed", reason: message },
        };
      }
    },
  });

  pi.registerTool({
    name: "subagent_message",
    label: "Pi Sigma Message",
    description: "Send a correction or additional context to one active Pi Sigma child. This continues the same task and does not create a child. Delivery reports transcript visibility, not confirmation that the model processed it.",
    promptSnippet: "Steer an active Pi Sigma child without cancelling or redispatching its task",
    promptGuidelines: [
      "Use only for running or retrying work and identify the task by full id or an unambiguous prefix.",
      "The message supplements the original task; it does not change role, workspace, or authorization roots.",
      "Give a real next work step or request a truthful progress report—never send mere OK/acknowledgement chatter, because any short non-empty assistant reply can be accepted as the task's final report.",
      "If delivery is rejected because the child is settling, inspect subagent_status before choosing a new task or revive.",
    ],
    executionMode: "parallel",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Exact task id or an unambiguous id prefix for an active task" }),
      message: Type.String({ minLength: 1, maxLength: 20_000, description: "Correction or additional context for the current task" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      if (!runtime) {
        return {
          content: [{ type: "text", text: "Pi Sigma messaging requires a persisted parent session. Record visibility does not confirm the model processed it." }],
          details: { queued: false, reason: "parent session is not persisted" },
        };
      }
      try {
        const delivery = await runtime.manager.sendMessage(params.taskId, params.message);
        if (delivery.queued) {
          const task = runtime.manager.resolveTask(params.taskId);
          if (task) pushPolicy.continueChild(task.taskId);
        }
        const acknowledgement = delivery.ackedAt
          ? `observed in child transcript at ${delivery.ackedAt}`
          : `not yet observed in child transcript: ${delivery.warning ?? delivery.error ?? "no transcript observation timestamp"}`;
        return {
          content: [{
            type: "text",
            text: delivery.queued
              ? `Pi Sigma follow-up ${delivery.followUpId} sent to attempt ${delivery.deliveredToAttempt}: ${acknowledgement}. Record visibility does not confirm the model processed it.`
              : `Pi Sigma follow-up ${delivery.followUpId} was not queued: ${acknowledgement}. Record visibility does not confirm the model processed it.`,
          }],
          details: delivery,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Pi Sigma follow-up rejected: ${message}. Record visibility does not confirm the model processed it.` }],
          details: { queued: false, reason: message },
        };
      }
    },
  });

  pi.registerTool({
    name: "subagent_interrupt",
    label: "Pi Sigma Interrupt",
    description: "Interrupt one active Pi Sigma child's current working turn with a single ESC while keeping the task alive; optionally redirect it immediately. Redirect delivery reports transcript visibility, not confirmation that the model processed it.",
    promptSnippet: "Stop a working child turn without cancelling the task, then optionally steer its next turn",
    promptGuidelines: [
      "Only a child currently observed as working can be interrupted; idle, done, unknown, or unreadable state is rejected.",
      "A blocked child is always rejected because it is showing a human-owned permission dialog; the parent may cancel but may not approve it.",
      "One invocation sends exactly one ESC. If took:false, do not retry blindly—inspect the child tab first.",
      "The task remains running after interruption. Supply redirect, or accept responsibility for a child stopped at its prompt until the stalled reminder and wall clock fallback.",
      "A redirect must continue real work or request a truthful progress report—never ask for mere OK/acknowledgement chatter, because that short reply can be accepted as the final report.",
    ],
    executionMode: "parallel",
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: "Exact task id or an unambiguous id prefix for an active task" }),
      redirect: Type.Optional(Type.String({ minLength: 1, maxLength: 20_000, description: "New direction to send through the existing follow-up channel after interruption; transcript visibility does not confirm model processing" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const runtime = getRuntime(ctx);
      if (!runtime) {
        return {
          content: [{ type: "text", text: "Pi Sigma interruption requires a persisted parent session." }],
          details: { took: false, reason: "parent session is not persisted" },
        };
      }
      try {
        const outcome = await runtime.manager.interrupt(params.taskId, params.redirect);
        if (outcome.redirect?.queued) pushPolicy.continueChild(outcome.taskId);
        const redirect = outcome.redirect
          ? ` Redirect ${outcome.redirect.queued ? "sent" : "not queued"}; ${outcome.redirect.ackedAt ? `observed in child transcript at ${outcome.redirect.ackedAt}` : `not yet observed in child transcript: ${outcome.redirect.warning ?? outcome.redirect.error ?? "no transcript observation timestamp"}`}. Record visibility does not confirm the model processed it.`
          : "";
        return {
          content: [{
            type: "text",
            text: outcome.took
              ? `Pi Sigma interrupted ${outcome.taskId} via ${outcome.via}; task remains running.${redirect} ${outcome.guidance}`
              : `Pi Sigma interrupt did not take for ${outcome.taskId} (${outcome.before} -> ${outcome.after}): ${outcome.reason ?? outcome.guidance}`,
          }],
          details: outcome,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Pi Sigma interrupt rejected: ${message}` }],
          details: { took: false, reason: message },
        };
      }
    },
  });

  registerRoleSettingsCommand(pi);

  pi.registerCommand("board", {
    description: "Open the Pi Sigma session board (keys shown in the panel footer)",
    handler: async (_args, ctx) => openPicker(ctx, { enablePins: true }),
  });

  pi.registerCommand("live", {
    description: "Open a live viewer for child sessions; use x x to cancel the selected active task",
    handler: async (args, ctx) => {
      const runtime = getRuntime(ctx);
      if (!runtime) {
        ctx.ui.notify("Pi Sigma live viewing requires a persisted parent session", "warning");
        return;
      }
      await openLiveViewer(ctx, runtime.manager, args.trim() || undefined);
    },
  });

  pi.registerCommand("tasks", {
    description: "List Pi Sigma child tasks, builds, and long local jobs for the current parent session",
    handler: async (_args, ctx) => {
      const runtime = getRuntime(ctx);
      await showTasks(ctx, runtime?.manager, [
        { kind: "build" as const, board: buildTasks },
        { kind: "job" as const, board: jobTasks },
      ]);
    },
  });

  pi.on("session_start", (_event, ctx) => {
    searchSession.abort();
    searchSession = new AbortController();
    activeSessionFile = ctx.sessionManager.getSessionFile() ?? undefined;
    // P0 (Plan B): re-arm the registration-time API for the new session. This
    // extension's handlers keep firing across session boundaries on the same
    // object, so an API retired at session_shutdown is restored here; if pi
    // still considers it stale, the first failing push retires it again
    // without crashing (see deliverPiMessage).
    activePi = pi;
    getRuntime(ctx);
  });

  // Sigma pushes are custom turns; only a new user turn re-arms background
  // wakeups. Clearing this on agent_start would let a push clear its own stop.
  pi.on("before_agent_start", (event, ctx) => {
    const parent = ctx.sessionManager.getSessionFile();
    if (parent && event.messageType === "user") {
      if (pushPolicy.startUserTurn(resolve(parent))) persistParentStop(ctx, false);
    }
  });
  pi.on("message_end", (event, ctx) => {
    const parent = ctx.sessionManager.getSessionFile();
    if (parent && event.message.role === "assistant" && event.message.stopReason === "aborted") {
      if (pushPolicy.stopParent(resolve(parent))) persistParentStop(ctx, true);
    }
  });
  pi.on("agent_settled", (event, ctx) => {
    const parent = ctx.sessionManager.getSessionFile();
    if (parent && event.aborted) {
      if (pushPolicy.stopParent(resolve(parent))) persistParentStop(ctx, true);
    }
  });

  pi.on("session_shutdown", async (event) => {
    // Pi's own SIGTERM handler awaits this event before draining input and
    // restoring the terminal. Never install a competing process signal handler;
    // only a real quit drains retained tabs. Reload/new/resume/fork leave their
    // live retention timers and revisit surfaces intact.
    // A session switch emits session_shutdown before the replacement session
    // starts. Keep the process-wide private hook installed across that
    // boundary; otherwise /resume silently falls back to native behavior
    // after the first switch. The host process will discard the hook on quit.
    //
    // P0 (Plan B): the registration-time API must not be used across a session
    // boundary — pi invalidates it ("This extension ctx is stale after session
    // replacement or reload"). Retire it so every timer-side push degrades
    // silently to the Job Board instead of crashing; session_start re-arms it.
    activePi = undefined;
    searchSession.abort();
    if (event.reason === "quit" || event.reason === "reload") {
      // These ends have no following session_start in this process. Stop every
      // runtime's stalled-supervision tick so a timer left behind cannot keep
      // firing against a dead session. Running children are NOT touched; a
      // reload's fresh extension instance rebinds the same live manager and
      // re-arms supervision without replacing its controllers or queue.
      for (const entry of runtimes.values()) entry.manager.disposeWatch();
      if (event.reason === "quit") {
        await closeRetainedChildTabsForSessionShutdown(event.reason);
        for (const entry of runtimes.values()) entry.manager.releaseOwnership();
        runtimes.clear();
      }
      uninstallSessionCompatibility();
    }
  });

  if (!compatibilityInstalled) {
    // Keep the user-visible status useful on Pi versions whose private
    // interactive API has changed. Native /resume remains the fallback picker.
    pi.on("session_start", (_event, ctx) => {
      if (ctx.hasUI) ctx.ui.setStatus("pi-sigma", "compatibility hook unavailable; use native /resume");
    });
  }
}

async function authorizeChildPaths(
  ctx: ExtensionContext,
  workspaceRoot: string,
  requestedPaths: readonly string[],
  accessKind: "read" | "read/write",
  signal?: AbortSignal,
): Promise<string[]> {
  // `/tmp` remains an automatic read root for compatibility, but it is no
  // longer an automatic write root. A fixer's transient files belong in its
  // per-task scratch directory (auto-created under /tmp/pi-sigma/), and any
  // other location below /tmp must be granted as a *concrete subdirectory*.
  // A bare top-level request is therefore refused up front with actionable
  // guidance, rather than offered a confirm dialog whose grant would then
  // fail in `resolveAuthorizedRoots`.
  const automaticRoots = accessKind === "read/write" ? [workspaceRoot] : automaticReadRoots(workspaceRoot);
  const home = canonicalExistingAncestor(homedir());
  const temp = safeTempRoot();
  for (const raw of requestedPaths) {
    const target = canonicalExistingAncestor(resolve(ctx.cwd, raw));
    if (target === home) {
      throw new WorkspacePolicyError(`${accessKind} directly to ~ is forbidden: ${raw}`);
    }
    if (automaticRoots.some((root) => isWithin(root, target))) continue;
    if (accessKind === "read/write" && target === temp) {
      throw new WorkspacePolicyError(
        `${accessKind} directly to the system temp top level is not granted: ${raw}; grant a concrete subdirectory under it (e.g. ${resolve(temp, "<name>")}/) instead — the task's automatic per-task scratch (${resolve(temp, "pi-sigma", "<taskId>")}/) is the writable temp location`,
      );
    }
    if (!ctx.hasUI) throw new WorkspacePolicyError(`visible authorization is required for child ${accessKind} path: ${raw}`);
    // Snapshot the policy at the start of this dialog: a settings save while it
    // is open must not change the verdict it is about to produce. Manual "No"
    // and ESC always deny; only a real timeout may apply `timeoutAction`, and
    // an external abort (turn ESC, teardown) always denies.
    const policy = authorizationPolicy();
    const baseMessage = `The child wants ${accessKind} access to:\n${target}\nThis path is outside its automatic ${accessKind === "read/write" ? "write workspace" : "read workspace and /tmp"} roots.`;
    const decision = await authorizePathDialog({
      title: "Authorize Pi Sigma child path?",
      message: authorizationPromptMessage(baseMessage, policy),
      policy,
      // The tool's own run signal is the authoritative cancellation source at
      // this call site (`agent-loop` hands it to `execute`); `ctx.signal` is the
      // same `agent.signal` and is only a fallback so an explicit `undefined`
      // never silently drops the cancel protection. Both live in pi's real
      // `ExtensionContext`/tool `execute` signatures.
      signal: signal ?? ctx.signal,
      subject: `${accessKind} ${target}`,
      notify: (message, level) => ctx.ui.notify(message, level),
      confirm: (title, message, options) => ctx.ui.confirm(title, message, options),
    });
    if (!decision.granted) {
      const reason = decision.via === "timeout"
        ? `child ${accessKind} path authorization timed out after ${policy.timeoutMs}ms with timeoutAction=${policy.timeoutAction}: ${raw}`
        : `authorization denied for child ${accessKind} path: ${raw}`;
      throw new WorkspacePolicyError(reason);
    }
  }
  return resolveAuthorizedReadRoots(ctx.cwd, workspaceRoot, requestedPaths);
}

async function showTasks(
  ctx: ExtensionCommandContext,
  manager: TaskManager | undefined,
  localTasks: Array<{ kind: "build" | "job"; board: ReturnType<typeof registerBuildTasks> }>,
): Promise<void> {
  if (!manager) {
    ctx.ui.notify("No persisted Pi Sigma parent session", "warning");
    return;
  }
  const rows = new Map<string, () => void | Promise<void>>();
  for (const task of manager.list()) {
    const followUps = task.followUps?.length ?? 0;
    const indicators = [
      isUnreconciled(task) ? "UNRECONCILED" : "",
      // F1: an observation about a live child, shown next to the status that is
      // still `running` — stalled is deliberately not a task status.
      isStalled(task) ? `STALLED ${stalledForSeconds(task) ?? "?"}s` : "",
      task.reviveCount ? `REVIVED ${task.reviveCount}` : "",
      followUps ? `FOLLOW-UPS ${followUps}` : "",
      manager.reusable(task.taskId) ? "RESUME RECOMMENDED" : "",
    ].filter(Boolean).join(" · ");
    const label = `${task.status}${indicators ? ` · ${indicators}` : ""} · ${task.role} · ${task.taskTitle} · ${task.taskId.slice(0, 8)}`;
    rows.set(label, () => ctx.ui.notify(formatTask(task, manager.reusable(task.taskId)), "info"));
  }
  try {
    for (const { kind, board } of localTasks) {
      for (const item of board.list(ctx)) {
        rows.set(`${item.state} · ${kind} · ${item.title} · ${item.id.slice(0, 8)}`, () => board.select(ctx, item.id));
      }
    }
  } catch (error) {
    ctx.ui.notify(`Could not load local tasks: ${String(error instanceof Error ? error.message : error)}`, "warning");
  }
  if (!rows.size) {
    ctx.ui.notify("No Pi Sigma tasks for this session", "info");
    return;
  }
  const selected = await ctx.ui.select("Pi Sigma Tasks", [...rows.keys()]);
  if (selected) await rows.get(selected)?.();
}

function formatTask(task: TaskRecord, reusable = false): string {
  return [
    `${task.status}: ${task.role} · ${task.taskTitle}${reusable ? " · RESUME RECOMMENDED" : ""}`,
    `Task: ${task.taskId}`,
    `Attempts: ${task.attempts.length} total · ${task.reviveCount ?? 0} revive(s)`,
    `Follow-ups: ${task.followUps?.length ?? 0} total · ${task.followUps?.filter((followUp) => !followUp.ackedAt).length ?? 0} not yet observed in child transcript`,
    task.revivedFrom ? `Revived from: ${task.revivedFrom.attemptId} · ${task.revivedFrom.reason}` : "",
    `Reconciled: ${task.reconciled === true ? `yes${task.reconciledAt ? ` (${task.reconciledAt})` : ""}` : "no"}`,
    `Phase: ${stalledPhase(task) ?? task.currentPhase ?? "unknown"}`,
    isStalled(task)
      ? `Stalled: reported after ${stalledForSeconds(task) ?? "?"}s without activity (idle threshold ${task.stalledThresholdSeconds ?? "?"}s); still running, nothing was cancelled — /live then x to cancel`
      : "",
    task.lastActivityAt ? `Last RPC activity: ${task.lastActivityAt}` : "",
    task.childSessionPath ? `Session: ${task.childSessionPath}` : "Session: pending",
    task.reportPath ? `Report: ${task.reportPath}` : "Report: pending",
    task.scratchRoot ? `Scratch: ${task.scratchRoot}${task.scratchExpiresAt ? ` (expires ${task.scratchExpiresAt})` : ""}` : "",
    task.securityWarnings?.length ? `Security warnings: ${task.securityWarnings.join(" | ")}` : "",
    task.error ? `Error: ${task.error}` : "",
  ].filter(Boolean).join("\n");
}

function isUnreconciled(task: TaskRecord): boolean {
  return (task.status === "completed" || task.status === "failed" || task.status === "cancelled" || task.status === "orphaned")
    && task.reconciled !== true;
}

function formatBoard(board: ReturnType<TaskManager["board"]>): string {
  return [
    "# Pi Sigma Job Board",
    "",
    "```json",
    JSON.stringify(board, null, 2),
    "```",
  ].join("\n");
}

function formatStatus(status: ReturnType<TaskManager["status"]>): string {
  const { report, ...metadata } = status;
  if (report !== undefined) {
    return [
      "# Pi Sigma task status",
      "",
      formatReportEnvelope(buildResultEnvelope({
        kind: status.stalled ? "stalled" : "result",
        taskId: status.taskId,
        role: status.role,
        title: status.title,
        status: status.status,
        selfReport: status.selfReport,
        report,
        model: status.model,
        attemptNumber: status.attemptNumber,
        reviveCount: status.reviveCount,
        transcriptPath: status.childSessionPath,
        reportPath: status.reportPath,
        actions: status.status === "completed" ? [] : ["inspect with /live", "use subagent with resume when appropriate"],
      })),
      "",
      "## Metadata",
      "",
      "```json",
      JSON.stringify(metadata, null, 2),
      "```",
    ].join("\n");
  }
  return [
    "# Pi Sigma task status",
    "",
    "```json",
    JSON.stringify(metadata, null, 2),
    "```",
  ].join("\n");
}

/**
 * Removed-parameter detectors. pi does **not** validate tool arguments —
 * `dist/core/tools/tool-definition-wrapper.js` hands `params` straight through
 * to `execute` — so deleting a field from the schema only stops *advertising*
 * it. A model with the old tool card in context, an older session, or stale
 * docs can still send it. These two helpers are the only place allowed to look
 * at a removed field, and they only report: nothing here may branch into a
 * wait. Reading `params.wait` / `params.waitFor` directly is a typecheck error,
 * and that is the real enforcement; `test/no-blocking-dispatch.test.ts` keeps
 * this inventory honest.
 */
function removedFlag(params: object, name: string): boolean {
  return (params as Record<string, unknown>)[name] !== undefined;
}

/** `waitFor` was renamed to `collect` and stopped blocking; the old spelling still means the same non-blocking read. */
function legacyWaitFor(params: object): string[] | undefined {
  const value = (params as Record<string, unknown>).waitFor;
  if (!Array.isArray(value)) return undefined;
  return value.filter((id): id is string => typeof id === "string" && id.length > 0);
}

/** One sentence, reused by both dispatch legs, so a stale `wait` is answered instead of silently ignored. */
const REMOVED_WAIT_NOTICE =
  "`wait` no longer exists: dispatch never blocks this turn. The report is pushed to you automatically when the child settles, so end your turn or do other independent work.";

function taskDetails(task: TaskRecord, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    taskId: task.taskId,
    status: task.status,
    role: task.role,
    title: task.taskTitle,
    attemptNumber: task.attemptNumber,
    // F1: the stall marker travels with every tool result, so the parent model
    // can see a degrading child without polling the board.
    stalled: isStalled(task),
    stalledForSeconds: stalledForSeconds(task),
    stalledSinceAt: task.stalledSinceAt,
    attempts: task.attempts,
    model: task.model,
    prompt: task.prompt,
    childPrompt: task.childPrompt,
    readRoots: task.readRoots,
    writeRoots: task.writeRoots,
    scratchRoot: task.scratchRoot,
    scratchExpiresAt: task.scratchExpiresAt,
    systemSnapshot: task.systemSnapshot,
    objectiveHash: task.objectiveHash,
    duplicateKey: task.duplicateKey,
    duplicateOverride: task.duplicateOverride,
    followUps: task.followUps,
    reviveCount: task.reviveCount,
    revivedFrom: task.revivedFrom,
    reviveHistory: task.reviveHistory,
    pendingRevive: task.pendingRevive,
    reconciled: task.reconciled,
    reconciledAt: task.reconciledAt,
    securityWarnings: task.securityWarnings,
    childSessionPath: task.childSessionPath,
    reportPath: task.reportPath,
    error: task.error,
    ...extra,
  };
}
