/**
 * A legitimately quiet, long-running command for liveness experiments.
 *
 * pi-sigma's child `run` tool allowlists `node scripts/*.ts`, so a probe that
 * needs a child to sit in its pane for a known number of seconds cannot use
 * `sleep`. This is that gap closed: it holds the pane, prints one tick per
 * interval (so the stalled watchdog sees a live command rather than silence),
 * and touches nothing else.
 *
 *   node scripts/hold-pane.ts [seconds]     default 60, max 1800
 */
const SECONDS = Math.min(1800, Math.max(1, Number(process.argv[2] ?? 60) || 60));
const TICK_MS = 10_000;

const started = Date.now();
const until = started + SECONDS * 1000;
let ticks = 0;

console.log(`[hold] start seconds=${SECONDS} pid=${process.pid}`);
while (Date.now() < until) {
  await new Promise((resolve) => setTimeout(resolve, Math.min(TICK_MS, until - Date.now())));
  ticks += 1;
  console.log(`[hold] tick=${ticks} elapsed=${Math.round((Date.now() - started) / 1000)}s`);
}
console.log(`[hold] done seconds=${SECONDS} ticks=${ticks}`);
