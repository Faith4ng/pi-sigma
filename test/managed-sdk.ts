import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { managedPi } from "../scripts/managed-pi.ts";

// Test-only resolution. Pi loads extensions against its own SDK, including
// the pi-ai extension view. SDK internals must still see the original pi-ai.
const sdk = managedPi();
const parentURL = pathToFileURL(join(sdk.release, "package.json")).href;
const project = new URL("../", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL;
    if (!specifier.startsWith("@earendil-works/") || !parent?.startsWith(project) || parent.slice(project.length).startsWith("node_modules/")) {
      return next(specifier, context);
    }
    if (specifier === "@earendil-works/pi-ai" && sdk.view) {
      return { url: pathToFileURL(sdk.view).href, shortCircuit: true };
    }
    return next(specifier, { ...context, parentURL });
  },
});
