/**
 * Backend selection for sigma children.
 *
 * `pane`  — the child is a real pi TUI in its own herdr tab (default inside
 *           herdr): full rendering, human takeover, real permission prompts.
 * `rpc`   — the legacy headless `pi --mode rpc` child. Kept deliberately: it is
 *           the only option on a bare SSH session or in CI, and it stays behind
 *           an explicit kill switch so flipping the default is reversible.
 */
import { paneBackendAvailable, runPaneChild } from "./pane-runner.ts";
import { runPiChild } from "./runner.ts";
import type { ChildRunOptions, ChildRunResult } from "./types.ts";

export type SigmaBackend = "pane" | "rpc";

export type ChildRunner = (options: ChildRunOptions) => Promise<ChildRunResult>;

export interface BackendChoice {
  backend: SigmaBackend;
  reason: string;
}

const defaultPaneGate = () => paneBackendAvailable();

export function selectBackend(
  env: NodeJS.ProcessEnv = process.env,
  gate: () => { available: boolean; reason?: string } = defaultPaneGate,
): BackendChoice {
  const requested = (env.PI_SIGMA_BACKEND ?? "auto").trim().toLowerCase();
  if (requested === "rpc" || requested === "headless") {
    return { backend: "rpc", reason: "PI_SIGMA_BACKEND forces the headless RPC runner" };
  }
  // Only probe when we might actually need it: a forced RPC must not depend on herdr.
  const probed = gate();
  if (requested === "pane") {
    return probed.available
      ? { backend: "pane", reason: "PI_SIGMA_BACKEND=pane" }
      : { backend: "rpc", reason: `pane requested but unavailable: ${probed.reason ?? "no reason given"}` };
  }
  if (requested !== "auto") {
    // A typo must degrade to detection, never to a backend that cannot run.
    // Measured on the old code: this branch returned pane unconditionally while
    // claiming "auto-detecting", so `PI_SIGMA_BACKEND=Pnae` (or an empty value)
    // on a bare SSH session broke every child spawn instead of falling back.
    return probed.available
      ? { backend: "pane", reason: `unknown PI_SIGMA_BACKEND="${requested}"; auto-detected pane` }
      : { backend: "rpc", reason: `unknown PI_SIGMA_BACKEND="${requested}" and no usable herdr: ${probed.reason ?? "no reason given"}` };
  }
  return probed.available
    ? { backend: "pane", reason: "herdr detected" }
    : { backend: "rpc", reason: `no usable herdr session: ${probed.reason ?? "no reason given"}` };
}

export function runnerFor(backend: SigmaBackend): ChildRunner {
  return backend === "pane" ? runPaneChild : runPiChild;
}
