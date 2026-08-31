// Kept as a compatibility import for anyone referring to the old child guard.
// New child processes load access-guard.ts directly so reads and writes share
// exactly the same path policy.
export { default } from "./access-guard.ts";
