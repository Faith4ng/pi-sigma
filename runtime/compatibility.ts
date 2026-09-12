import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export type PickerOpener = (ctx: ExtensionCommandContext) => void | Promise<void>;

let originalShowSessionSelector: Function | undefined;
let patchedShowSessionSelector: Function | undefined;
let activeOpener: PickerOpener | undefined;

/**
 * Replace the interactive native session selector when its private shape is
 * recognizable. The native method remains the fallback on mismatch.
 *
 * Only `/resume` is taken over. The native `/session` stays pi's own: pi
 * dispatches builtin slash commands before extension commands, so an
 * extension can never own that name by registering it (pi reports it as a
 * builtin conflict and skips it in autocomplete), and patching that method
 * away would cost the user pi's only token/cost readout. The board is a
 * registered command: `/board`.
 */
export function installSessionCompatibility(opener: PickerOpener): boolean {
  activeOpener = opener;
  if (originalShowSessionSelector) return true;

  const prototype = (InteractiveMode as any)?.prototype;
  if (!prototype || typeof prototype.showSessionSelector !== "function") {
    activeOpener = undefined;
    return false;
  }

  originalShowSessionSelector = prototype.showSessionSelector;
  patchedShowSessionSelector = function (this: unknown) {
    const context = getCommandContext(this);
    if (!context || !activeOpener) {
      return originalShowSessionSelector?.call(this);
    }
    void Promise.resolve(activeOpener(context)).catch((error) => {
      context.ui.notify(`Pi Sigma session picker failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    });
  };
  prototype.showSessionSelector = patchedShowSessionSelector;
  return true;
}

export function uninstallSessionCompatibility(): void {
  const prototype = (InteractiveMode as any)?.prototype;
  if (prototype) {
    if (patchedShowSessionSelector && prototype.showSessionSelector === patchedShowSessionSelector) {
      prototype.showSessionSelector = originalShowSessionSelector;
    }
  }
  originalShowSessionSelector = undefined;
  patchedShowSessionSelector = undefined;
  activeOpener = undefined;
}

function getCommandContext(instance: unknown): ExtensionCommandContext | undefined {
  const session = (instance as any)?.session;
  const runner = session?.extensionRunner;
  if (!runner || typeof runner.createCommandContext !== "function") return undefined;
  return runner.createCommandContext() as ExtensionCommandContext;
}
