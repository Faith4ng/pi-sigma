import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { registerSigma } from "./runtime/main.ts";

export default function registerPiSigma(pi: ExtensionAPI): void {
  registerSigma(pi, fileURLToPath(import.meta.url));
}
