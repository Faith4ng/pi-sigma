/** Optional self-report tool: returns structured details without external effects or task transitions. */

import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  DELIVERY_STATUSES,
  SELF_REPORT_TOOL_NAME,
  VERIFICATION_STATUSES,
  buildSelfReportDetails,
  parseSelfReport,
} from "../self-report.ts";

const parameters = Type.Object({
  delivery: Type.Union(DELIVERY_STATUSES.map((status) => Type.Literal(status)), {
    description:
      "What you actually delivered: completed (the task's deliverable is done), partial (some of it is done), blocked (you could not deliver it), or unknown (no declaration).",
  }),
  verification: Type.Union(VERIFICATION_STATUSES.map((status) => Type.Literal(status)), {
    description:
      "Verification self-report: passed (verification ran and succeeded), failed (verification ran and failed), not_run (no verification was run), or unknown (no declaration). This is not independent verification and grants no permission to run verification.",
  }),
});

/** SDK-supported safety hints for this argument-only tool. */
export const SELF_REPORT_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const selfReportTool = defineTool({
  name: SELF_REPORT_TOOL_NAME,
  label: "Child Self-Report",
  defaultActive: false,
  description:
    "Optional self-report of delivery and verification. Call alone, after other work, immediately before the final answer; otherwise it may not be used. A later user message, tool activity, or ESC invalidates the declaration. Missing declarations remain unknown. This is a self-report only, not independent verification: it does not change the task status, does not end the task, and does not alter the final answer format. If the Task forbids tools or requires an explicit output protocol, obey the Task and skip this tool when incompatible. It grants no permission to execute verification.",
  parameters,
  annotations: SELF_REPORT_ANNOTATIONS,
  async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
    if (signal?.aborted) throw new Error("self_report aborted; no declaration recorded.");

    // Recheck even when a host skips schema validation.
    const report = parseSelfReport(params);
    if (!report) throw new Error("Invalid self_report: delivery and verification must be declared enum values.");

    const details = buildSelfReportDetails(report);
    return {
      content: [
        {
          type: "text",
          text: `Recorded self-report: delivery=${details.delivery}, verification=${details.verification}. Self-report only; not independent verification.`,
        },
      ],
      details,
    };
  },
});

export default function registerSelfReport(pi: ExtensionAPI): void {
  pi.registerTool(selfReportTool);
}
