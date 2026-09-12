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
 * Pure heartbeat state machine. `epoch:count` is deliberately content-free:
 * `count` increases once per accepted delta and `epoch` changes at every turn /
 * session boundary. Thus every publication is distinguishable within a child,
 * while an unchanged or expired token is never evidence at the parent.
 */
interface GenerationHeartbeatOptions {
  refreshMs?: number;
  now?: () => number;
  publish: (value: string) => void;
  schedule?: Scheduler;
}

export class GenerationHeartbeat {
  private epoch = 0;
  private deltaCount = 0;
  private published: string | undefined;
  private publishedAt: number | undefined;
  private timer: TimerHandle | undefined;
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

  /** Turn/session boundaries invalidate the previous count without reusing it. */
  boundary(now = (this.options.now ?? Date.now)()): void {
    this.stopTimer();
    this.epoch += 1;
    this.deltaCount = 0;
    this.publishNow(now);
  }

  dispose(): void {
    this.stopTimer();
  }

  private value(): string {
    return `${this.epoch}:${this.deltaCount}`;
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
  const heartbeat = new GenerationHeartbeat({
    refreshMs: generationRefreshMs(process.env),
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
  // Spell these out so ExtensionAPI's event-specific overloads keep checking
  // every real event name and payload independently.
  pi.on("message_end", boundary);
  pi.on("turn_end", boundary);
  pi.on("agent_end", boundary);
  pi.on("session_start", boundary);
}
