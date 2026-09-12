/**
 * Child-side generation heartbeat.
 *
 * External observers cannot see a thinking-only turn move: herdr's lifecycle
 * level, the transcript mtime, pane body and pi footer usage totals can all stay
 * fixed until the assistant message ends. Pi's `message_update` stream is the
 * one place that sees provider deltas while that turn is in flight. This bridge
 * counts event kinds only (never text or delta size) and publishes a throttled
 * counter through pane metadata's arbitrary-key `tokens` channel.
 *
 * The same token also carries the one signal deltas cannot cover: a *tool* that
 * is executing silently. pi's `tool_execution_start` / `tool_execution_end`
 * events say a tool is in flight without revealing which one, what it was given,
 * or what it printed, so a third counter (`toolTicks`) rides along as a `tN`
 * segment and moves on a timer for as long as a tool is flying. That channel is
 * deliberately finite: past `PI_SIGMA_TOOL_INFLIGHT_MAX_MS` from the first tool
 * start of the round the bridge goes silent, because "a tool has been running
 * for 15 minutes with no output" is exactly the hang the parent must still be
 * allowed to report. Evidence that never expires would turn a false positive
 * into a false negative.
 *
 * Never move this to `state_labels`: that map has herdr's fixed vocabulary and
 * is replaced by each writer. Live probes accepted `blocked`, `working`, `idle`,
 * and `done`, but rejected `generating`, `waiting`, `thinking`, and `sigma` as
 * unknown state labels. A generation write there would both fail and risk
 * overwriting H5's `state_labels.blocked` waiting reason.
 *
 * Bystander contract: telemetry failure must never affect the model turn. Every
 * callback/timer is guarded, metadata writes are fire-and-forget, and the timer
 * is unref'd. A plain human `pi` has no HERDR_PANE_ID/socket and stays silent.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { reportPaneMetadata } from "../herdr.ts";

/** The namespaced `tokens` key consumed by the parent runner. */
export const GENERATION_TOKEN_KEY = "sigma_gen";
export const DEFAULT_GENERATION_REFRESH_MS = 15_000;
export const DEFAULT_GENERATION_TOKEN_TTL_MS = 60_000;

/**
 * How long "a tool is in flight" may count as activity for one round. Five
 * minutes of a silent command is ordinary; a quarter of an hour of it is the
 * thing a supervisor must hear about, so the heartbeat stops rather than the
 * hang being laundered. Override with `PI_SIGMA_TOOL_INFLIGHT_MAX_MS`.
 */
export const DEFAULT_TOOL_INFLIGHT_MAX_MS = 900_000;

export const GENERATION_DELTA_TYPES = ["thinking_delta", "text_delta", "toolcall_delta"] as const;
export type GenerationDeltaType = typeof GENERATION_DELTA_TYPES[number];

export function isGenerationDelta(type: unknown): type is GenerationDeltaType {
  return typeof type === "string" && (GENERATION_DELTA_TYPES as readonly string[]).includes(type);
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value?.trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function generationRefreshMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveNumber(env.PI_SIGMA_GENERATION_REFRESH_MS, DEFAULT_GENERATION_REFRESH_MS);
}

/** Keep several refresh opportunities inside the TTL, even after an override. */
export function generationTokenTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(DEFAULT_GENERATION_TOKEN_TTL_MS, generationRefreshMs(env) * 4);
}

export function generationBridgeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PI_SIGMA_GENERATION_BRIDGE ?? "1").trim() !== "0";
}

/**
 * The tool-in-flight half of the heartbeat, on by default. `0` is the documented
 * off switch and turns off **both** halves of the fix: the child stops tracking
 * tools *and* the parent's transcript fallback (`TaskManager`), which is the
 * single gate for the pair. Junk values fall back to "on" like every other knob
 * here; only the exact `0` disables.
 */
export function toolInFlightEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PI_SIGMA_TOOL_INFLIGHT ?? "1").trim() !== "0";
}

/** Ceiling on tool-in-flight evidence; garbage falls back to the default. */
export function toolInFlightMaxMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveNumber(env.PI_SIGMA_TOOL_INFLIGHT_MAX_MS, DEFAULT_TOOL_INFLIGHT_MAX_MS);
}

/**
 * The one wire format, shared by the publisher and the reader: `epoch:count`, or
 * `epoch:count:tN` while the tool heartbeat is on. `N` is a count of tool
 * *publications*, never a duration, a tool name or an output size.
 *
 * With the heartbeat off the value is the pre-fix two-segment form, byte for
 * byte: `PI_SIGMA_TOOL_INFLIGHT=0` then means "this child publishes exactly what
 * it published before the fix", which is what the parent's legacy branch — and a
 * reloaded parent watching an old child — has to cope with anyway.
 */
export function formatGenerationToken(epoch: number, deltaCount: number, toolTicks?: number): string {
  return toolTicks === undefined ? `${epoch}:${deltaCount}` : `${epoch}:${deltaCount}:t${toolTicks}`;
}

/**
 * The `t` segment of a token, or `undefined` when it carries none — a legacy
 * two-segment token, a malformed one, or a value that is not a string at all.
 * Exported for the parent side, so "what counts as the tool part" has one
 * definition instead of a parser on each end of the socket.
 */
export function generationTokenToolTicks(token: unknown): number | undefined {
  if (typeof token !== "string") return undefined;
  const parts = token.split(":");
  if (parts.length !== 3) return undefined;
  const tool = parts[2] ?? "";
  if (!/^t[0-9]+$/u.test(tool)) return undefined;
  return Number(tool.slice(1));
}

/** Pure payload seam: regression tests pin that generation never writes H5's map. */
export function generationHeartbeatMetadata(value: string, ttlMs: number): {
  tokens: Record<string, string>;
  ttlMs: number;
} {
  return { tokens: { [GENERATION_TOKEN_KEY]: value }, ttlMs };
}

type TimerHandle = ReturnType<typeof setTimeout>;
type Scheduler = (callback: () => void, delayMs: number) => TimerHandle;

/**
 * Pure heartbeat state machine. The token is deliberately content-free: `count`
 * increases once per accepted delta, `toolTicks` once per tool-heartbeat
 * publication, and `epoch` changes at every turn / session boundary. Thus every
 * publication is distinguishable within a child, while an unchanged or expired
 * token is never evidence at the parent.
 *
 * `toolHeartbeat` defaults to **off**, which is the pre-fix machine down to the
 * published bytes; `registerGenerationBridge` passes the env-derived value, so
 * the shipped path is the three-segment one. The default is a test seam, not a
 * product setting, and the regression pins in `test/generation-bridge.test.ts`
 * read it as exactly that.
 */
interface GenerationHeartbeatOptions {
  refreshMs?: number;
  now?: () => number;
  publish: (value: string) => void;
  schedule?: Scheduler;
  /** Track in-flight tool calls and tick `toolTicks` while one is flying. */
  toolHeartbeat?: boolean;
  toolInFlightMaxMs?: number;
}

export class GenerationHeartbeat {
  private epoch = 0;
  private deltaCount = 0;
  private toolTicks = 0;
  private toolsInFlight = 0;
  private toolWindowStartedAt: number | undefined;
  private published: string | undefined;
  private publishedAt: number | undefined;
  private timer: TimerHandle | undefined;
  private toolTimer: TimerHandle | undefined;
  private readonly options: GenerationHeartbeatOptions;

  constructor(options: GenerationHeartbeatOptions) {
    this.options = options;
  }

  observe(type: unknown, now = (this.options.now ?? Date.now)()): boolean {
    if (!isGenerationDelta(type)) return false;
    this.deltaCount += 1;
    this.publishWhenDue(now);
    return true;
  }

  /**
   * A tool began executing. Publication is immediate — a silent `run` must not
   * have to survive one more refresh interval before it is provably alive — and
   * the ceiling is armed by the *first* start of the round, so concurrent or
   * nested tools cannot each buy a fresh 15 minutes.
   *
   * Returns whether the call produced evidence; the event's own payload is never
   * read, which is what keeps this a liveness signal rather than a second
   * transcript.
   */
  toolStart(now = (this.options.now ?? Date.now)()): boolean {
    if (!this.options.toolHeartbeat) return false;
    this.toolsInFlight += 1;
    if (this.toolsInFlight === 1) this.toolWindowStartedAt = now;
    const ticked = this.tickTool(now);
    this.armToolTicker();
    return ticked;
  }

  /** The last tool of the round finished: stop the ticker, then publish once more. */
  toolEnd(now = (this.options.now ?? Date.now)()): boolean {
    if (!this.options.toolHeartbeat) return false;
    // An end we never saw start (a reload between the events, a boundary that
    // retired the round) is not evidence, and must not invent a publication.
    if (this.toolsInFlight === 0) return false;
    this.toolsInFlight -= 1;
    if (this.toolsInFlight > 0) return false;
    this.stopToolTicker();
    const ticked = this.tickTool(now);
    this.toolWindowStartedAt = undefined;
    return ticked;
  }

  /** Turn/session boundaries invalidate the previous count without reusing it. */
  boundary(now = (this.options.now ?? Date.now)()): void {
    this.stopTimer();
    this.stopToolTicker();
    this.epoch += 1;
    this.deltaCount = 0;
    this.toolTicks = 0;
    this.toolsInFlight = 0;
    this.toolWindowStartedAt = undefined;
    this.publishNow(now);
  }

  dispose(): void {
    this.stopTimer();
    this.stopToolTicker();
  }

  private value(): string {
    return formatGenerationToken(
      this.epoch,
      this.deltaCount,
      this.options.toolHeartbeat ? this.toolTicks : undefined,
    );
  }

  /**
   * One tool-heartbeat publication, unless the round is past its ceiling.
   * Past the ceiling the token simply stops moving, herdr's TTL retires it, and
   * the parent sees exactly the silence it is supposed to report.
   */
  private tickTool(now: number): boolean {
    if (this.pastToolCeiling(now)) {
      this.stopToolTicker();
      return false;
    }
    this.toolTicks += 1;
    this.publishNow(now);
    return true;
  }

  private pastToolCeiling(now: number): boolean {
    const startedAt = this.toolWindowStartedAt;
    if (startedAt === undefined) return false;
    const maxMs = this.options.toolInFlightMaxMs ?? DEFAULT_TOOL_INFLIGHT_MAX_MS;
    return now - startedAt >= maxMs;
  }

  /** Re-arm the in-flight ticker. One timer at a time, and never past the ceiling. */
  private armToolTicker(): void {
    if (!this.options.toolHeartbeat || this.toolTimer) return;
    if (this.toolsInFlight <= 0) return;
    if (this.pastToolCeiling((this.options.now ?? Date.now)())) return;
    const refreshMs = this.options.refreshMs ?? DEFAULT_GENERATION_REFRESH_MS;
    const schedule = this.options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    try {
      const timer = schedule(() => {
        this.toolTimer = undefined;
        try {
          const now = (this.options.now ?? Date.now)();
          if (this.toolsInFlight <= 0) return;
          if (!this.tickTool(now)) return;
          this.armToolTicker();
        } catch (error: unknown) {
          console.error(`[pi-sigma] generation bridge tool tick suppressed: ${String((error as Error)?.message ?? error)}`);
        }
      }, refreshMs);
      timer.unref?.();
      this.toolTimer = timer;
    } catch (error: unknown) {
      console.error(`[pi-sigma] generation bridge tool scheduling suppressed: ${String((error as Error)?.message ?? error)}`);
    }
  }

  private stopToolTicker(): void {
    if (!this.toolTimer) return;
    clearTimeout(this.toolTimer);
    this.toolTimer = undefined;
  }

  private publishWhenDue(now: number): void {
    const value = this.value();
    if (value === this.published) return;
    const refreshMs = this.options.refreshMs ?? DEFAULT_GENERATION_REFRESH_MS;
    if (this.publishedAt === undefined || now - this.publishedAt >= refreshMs) {
      this.publishNow(now);
      return;
    }
    if (this.timer) return;
    const schedule = this.options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    try {
      const timer = schedule(() => {
        this.timer = undefined;
        try {
          this.publishWhenDue((this.options.now ?? Date.now)());
        } catch (error: unknown) {
          console.error(`[pi-sigma] generation bridge timer suppressed: ${String((error as Error)?.message ?? error)}`);
        }
      }, Math.max(1, refreshMs - (now - this.publishedAt)));
      timer.unref?.();
      this.timer = timer;
    } catch (error: unknown) {
      console.error(`[pi-sigma] generation bridge scheduling suppressed: ${String((error as Error)?.message ?? error)}`);
    }
  }

  private publishNow(now: number): void {
    const value = this.value();
    if (value === this.published) return;
    try {
      this.options.publish(value);
      this.published = value;
      this.publishedAt = now;
    } catch (error: unknown) {
      console.error(`[pi-sigma] generation bridge publish suppressed: ${String((error as Error)?.message ?? error)}`);
    }
  }

  private stopTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

export default function registerGenerationBridge(pi: ExtensionAPI): void {
  if (!generationBridgeEnabled(process.env)) return;

  const paneId = process.env.HERDR_PANE_ID?.trim() ?? "";
  const socketPath = process.env.HERDR_SOCKET_PATH?.trim() ?? "";
  const trackTools = toolInFlightEnabled(process.env);
  const heartbeat = new GenerationHeartbeat({
    refreshMs: generationRefreshMs(process.env),
    toolHeartbeat: trackTools,
    toolInFlightMaxMs: toolInFlightMaxMs(process.env),
    publish: (value) => {
      if (!paneId || !socketPath) return;
      try {
        void reportPaneMetadata({
          paneId,
          socketPath,
          ...generationHeartbeatMetadata(value, generationTokenTtlMs(process.env)),
        }).then(
          (ok) => {
            if (!ok) console.error("[pi-sigma] generation bridge: heartbeat was not accepted by herdr");
          },
          (error: unknown) => {
            console.error(`[pi-sigma] generation bridge: heartbeat threw: ${String((error as Error)?.message ?? error)}`);
          },
        );
      } catch (error: unknown) {
        console.error(`[pi-sigma] generation bridge send suppressed: ${String((error as Error)?.message ?? error)}`);
      }
    },
  });

  const guarded = (fn: () => void): void => {
    try {
      fn();
    } catch (error: unknown) {
      console.error(`[pi-sigma] generation bridge suppressed an exception: ${String((error as Error)?.message ?? error)}`);
    }
  };

  pi.on("message_update", (event) => {
    // Read the event discriminator only. Never inspect delta/message content.
    guarded(() => heartbeat.observe(event.assistantMessageEvent?.type));
  });
  const boundary = (): void => guarded(() => heartbeat.boundary());
  if (trackTools) {
    // Count the events; read nothing from them. `tool_execution_update` is
    // deliberately NOT a source: sigma's fixer `run` buffers its whole output and
    // never streams an update, so subscribing to it would add nothing and invite
    // someone to start forwarding its payload. An update that never arrives is
    // exactly the case this channel exists to cover.
    pi.on("tool_execution_start", () => {
      guarded(() => {
        heartbeat.toolStart();
      });
    });
    pi.on("tool_execution_end", () => {
      guarded(() => {
        heartbeat.toolEnd();
      });
    });
  }
  // Spell these out so ExtensionAPI's event-specific overloads keep checking
  // every real event name and payload independently.
  pi.on("message_end", boundary);
  pi.on("turn_end", boundary);
  pi.on("agent_end", boundary);
  pi.on("session_start", boundary);
}
