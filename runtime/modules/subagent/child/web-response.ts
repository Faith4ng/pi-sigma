import { abortable } from "../../../sigma/run-lifecycle.ts";

export const MAX_WEB_RESPONSE_BYTES = 2 * 1024 * 1024;
export const WEB_REQUEST_TIMEOUT_MS = 30_000;
export interface WebResponseLimits { timeoutMs?: number; maxBytes?: number; truncate?: boolean }
export class WebResponseError extends Error {
  readonly category: "timeout" | "network";
  constructor(message: string, category: "timeout" | "network") {
    super(message); this.name = category === "timeout" ? "TimeoutError" : "WebResponseError"; this.category = category;
  }
}
export function cancelResponse(response: Response, reason?: unknown): void {
  try { void response.body?.cancel(reason).catch(() => {}); } catch { /* already consumed/locked */ }
}

/** One deadline from before DNS until the final response body closes. */
export function requestBudget(signals: Array<AbortSignal | null | undefined>, timeoutMs = WEB_REQUEST_TIMEOUT_MS) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("request timeout must be positive");
  const controller = new AbortController();
  const inputs = [...new Set(signals.filter((signal): signal is AbortSignal => Boolean(signal)))];
  const abort = (event: Event) => controller.abort((event.target as AbortSignal).reason);
  for (const signal of inputs) {
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) controller.abort(signal.reason);
  }
  const timer = setTimeout(() => controller.abort(new WebResponseError(`web request exceeded ${timeoutMs}ms (including DNS, redirects and body)`, "timeout")), timeoutMs);
  timer.unref?.();
  let disposed = false;
  return { signal: controller.signal, dispose() {
    if (disposed) return; disposed = true;
    clearTimeout(timer);
    for (const signal of inputs) signal.removeEventListener("abort", abort);
  } };
}

/** Pull-based limit covers decompressed bytes, not just Content-Length. */
export function boundedResponse(response: Response, budget: ReturnType<typeof requestBudget>, limits: WebResponseLimits) {
  const maxBytes = limits.maxBytes ?? MAX_WEB_RESPONSE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) { cancelResponse(response); budget.dispose(); throw new RangeError("response byte limit must be positive"); }
  const state = { bytes: 0, truncated: false };
  if (!response.body) { budget.dispose(); return { response, body: state }; }
  const reader = response.body.getReader();
  let finished = false;
  let output: ReadableStreamDefaultController<Uint8Array>;
  const release = () => { try { reader.releaseLock(); } catch { /* a late read is still pending */ } };
  const finish = (cancel: boolean, reason?: unknown) => {
    if (finished) return; finished = true;
    budget.signal.removeEventListener("abort", aborted); budget.dispose();
    if (cancel) { try { void reader.cancel(reason).then(release, release); } catch { release(); } }
    else release();
  };
  const aborted = () => {
    const reason = budget.signal.reason ?? new DOMException("Operation aborted", "AbortError");
    output.error(reason); finish(true, reason);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller; budget.signal.addEventListener("abort", aborted, { once: true });
      if (budget.signal.aborted) aborted();
    },
    async pull(controller) {
      if (finished) return;
      try {
        const item = await abortable(reader.read(), budget.signal);
        if (finished) return;
        if (item.done) { controller.close(); finish(false); return; }
        const remaining = maxBytes - state.bytes;
        if (item.value.byteLength > remaining) {
          state.truncated = true;
          if (limits.truncate) {
            if (remaining) { controller.enqueue(item.value.slice(0, remaining)); state.bytes += remaining; }
            controller.close(); finish(true);
          } else {
            const reason = new WebResponseError(`web response exceeded ${maxBytes} bytes; partial JSON/SSE was rejected`, "network");
            controller.error(reason); finish(true, reason);
          }
          return;
        }
        state.bytes += item.value.byteLength; controller.enqueue(item.value);
      } catch (error) { if (!finished) { controller.error(error); finish(true, error); } }
    },
    cancel(reason) { finish(true, reason); },
  }, { highWaterMark: 0 });
  const headers = new Headers(response.headers);
  headers.delete("content-length"); headers.delete("content-encoding");
  try { return { response: new Response(stream, { status: response.status, statusText: response.statusText, headers }), body: state }; }
  catch (error) { finish(true, error); throw error; }
}
