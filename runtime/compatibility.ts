import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export type PickerOpener = (ctx: ExtensionCommandContext) => void | Promise<void>;

let originalShowSessionSelector: Function | undefined;
let originalHandleSessionCommand: Function | undefined;
let patchedShowSessionSelector: Function | undefined;
let patchedHandleSessionCommand: Function | undefined;
let activeOpener: PickerOpener | undefined;

/**
 * Replace the interactive native session entry points when their private
 * shape is recognizable. The native methods remain the fallback on mismatch.
 */
export function installSessionCompatibility(opener: PickerOpener): boolean {
  activeOpener = opener;
  if (originalShowSessionSelector || originalHandleSessionCommand) return true;

  const prototype = (InteractiveMode as any)?.prototype;
  if (!prototype || typeof prototype.showSessionSelector !== "function" || typeof prototype.handleSessionCommand !== "function") {
    activeOpener = undefined;
    return false;
  }

  originalShowSessionSelector = prototype.showSessionSelector;
  originalHandleSessionCommand = prototype.handleSessionCommand;
  patchedShowSessionSelector = function (this: unknown) {
    const context = getCommandContext(this);
    if (!context || !activeOpener) {
      return originalShowSessionSelector?.call(this);
    }
    void Promise.resolve(activeOpener(context)).catch((error) => {
      context.ui.notify(`Pi Sigma session picker failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    });
  };
  patchedHandleSessionCommand = function (this: unknown) {
    const context = getCommandContext(this);
    if (!context || !activeOpener) {
      return originalHandleSessionCommand?.call(this);
    }
    void Promise.resolve(activeOpener(context)).catch((error) => {
      context.ui.notify(`Pi Sigma session picker failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    });
  };
  prototype.showSessionSelector = patchedShowSessionSelector;
  prototype.handleSessionCommand = patchedHandleSessionCommand;
  return true;
}

export function uninstallSessionCompatibility(): void {
  const prototype = (InteractiveMode as any)?.prototype;
  if (prototype) {
    if (patchedShowSessionSelector && prototype.showSessionSelector === patchedShowSessionSelector) {
      prototype.showSessionSelector = originalShowSessionSelector;
    }
    if (patchedHandleSessionCommand && prototype.handleSessionCommand === patchedHandleSessionCommand) {
      prototype.handleSessionCommand = originalHandleSessionCommand;
    }
  }
  originalShowSessionSelector = undefined;
  originalHandleSessionCommand = undefined;
  patchedShowSessionSelector = undefined;
  patchedHandleSessionCommand = undefined;
  activeOpener = undefined;
}

function getCommandContext(instance: unknown): ExtensionCommandContext | undefined {
  const session = (instance as any)?.session;
  const runner = session?.extensionRunner;
  if (!runner || typeof runner.createCommandContext !== "function") return undefined;
  return runner.createCommandContext() as ExtensionCommandContext;
}
