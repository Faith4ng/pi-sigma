/**
 * User-scope Pi Sigma entrypoint.
 *
 * Deployment layout, maintained by `npm run install:runtime`
 * (scripts/link-runtime.sh):
 *
 * - `./pi-sigma-runtime/` is a symlink into the development repository —
 *   edits there take effect on the next `/reload`;
 * - this file is a *copy* of the repository's `bootstrap/pi-sigma.ts`,
 *   refreshed by re-running `install:runtime` (the script cmp-verifies it);
 * - moving or renaming the repository breaks the runtime symlink — re-run
 *   `npm run install:runtime` from the new location to re-link.
 */
export { default } from "./pi-sigma-runtime/main.ts";
