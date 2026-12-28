import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { installAutoName } from "./sigma/auto-name.ts";
import { registerRoleSettingsCommand } from "./sigma/role-settings.ts";
import { registerTasksCommand } from "./sigma/tasks.ts";
import { registerGate } from "./modules/gate/extension.ts";
import { registerJobs } from "./modules/job/extension.ts";
import { registerReviewer } from "./modules/reviewer/extension.ts";
import { registerSubagent } from "./modules/subagent/extension.ts";

/** One Pi extension. Children load only their explicitly selected entry points. */
export default function registerPiSigma(pi: ExtensionAPI): void {
  registerSigma(pi, fileURLToPath(import.meta.url));
}

// Pi records the loaded entry file as the tool origin, including direct -e loads.
export function registerSigma(pi: ExtensionAPI, origin: string): void {
  if (process.env.PI_SIGMA_CHILD === "1") return;

  registerGate(pi, "parent");
  const dispatchReview = registerReviewer(pi, origin);
  const jobs = registerJobs(pi);
  installAutoName(pi);
  const children = registerSubagent(pi, dispatchReview);
  registerRoleSettingsCommand(pi);
  registerTasksCommand(pi, children, jobs);
}
