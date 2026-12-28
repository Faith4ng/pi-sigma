/** Pure protocol for optional tool-result self-reports, not TaskStatus or independent verification. */

/** What the child claims it delivered. `unknown` means "did not declare". */
export const DELIVERY_STATUSES = ["unknown", "completed", "partial", "blocked"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** What the child claims it verified. `unknown` is not the same as `not_run`. */
export const VERIFICATION_STATUSES = ["unknown", "not_run", "passed", "failed"] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

/** The one declaration a child may make. Both fields are always required. */
export interface ChildSelfReport {
  readonly delivery: DeliveryStatus;
  readonly verification: VerificationStatus;
}

/** Versioned tool-result details marker. */
export const SELF_REPORT_DETAILS_KIND = "pi-sigma:self-report" as const;
export const SELF_REPORT_DETAILS_VERSION = 1 as const;

/** The registered tool name. Kept here so the wire identity has one source. */
export const SELF_REPORT_TOOL_NAME = "self_report" as const;

/** `details` payload of a `self_report` tool result. */
export interface SelfReportDetails {
  readonly kind: typeof SELF_REPORT_DETAILS_KIND;
  readonly version: typeof SELF_REPORT_DETAILS_VERSION;
  readonly delivery: DeliveryStatus;
  readonly verification: VerificationStatus;
}

/** Missing declarations remain unknown; freeze the shared default against mutation. */
export const UNKNOWN_SELF_REPORT: Readonly<ChildSelfReport> = Object.freeze({
  delivery: "unknown",
  verification: "unknown",
});

function isDeliveryStatus(value: unknown): value is DeliveryStatus {
  return typeof value === "string" && (DELIVERY_STATUSES as readonly string[]).includes(value);
}

function isVerificationStatus(value: unknown): value is VerificationStatus {
  return typeof value === "string" && (VERIFICATION_STATUSES as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Validate both enums, discard extra keys, and never infer from prose or exit codes. */
export function parseSelfReport(value: unknown): ChildSelfReport | undefined {
  if (!isRecord(value)) return undefined;
  const delivery = value.delivery;
  const verification = value.verification;
  if (!isDeliveryStatus(delivery) || !isVerificationStatus(verification)) return undefined;
  return { delivery, verification };
}

/** Build the versioned `details` payload for a validated declaration. */
export function buildSelfReportDetails(report: ChildSelfReport): SelfReportDetails {
  return {
    kind: SELF_REPORT_DETAILS_KIND,
    version: SELF_REPORT_DETAILS_VERSION,
    delivery: report.delivery,
    verification: report.verification,
  };
}

/** Reject missing/foreign markers, unsupported versions, or invalid enum fields. */
export function parseSelfReportDetails(value: unknown): ChildSelfReport | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind !== SELF_REPORT_DETAILS_KIND) return undefined;
  if (value.version !== SELF_REPORT_DETAILS_VERSION) return undefined;
  return parseSelfReport(value);
}
