import { asRecord } from "../../sigma/values.ts";

export const LIBRARIAN_SEARCH_GRANT_ENV = "PI_SIGMA_LIBRARIAN_SEARCH_GRANT";

export const SEARCH_LIMITS = {
  queryChars: 2000, objectiveChars: 8000, min: 1, max: 10, default: 5,
} as const;

export const INVALID_SEARCH_REQUEST = `Search requires a non-empty query (max ${SEARCH_LIMITS.queryChars} characters), an optional integer limit from ${SEARCH_LIMITS.min} to ${SEARCH_LIMITS.max}, and an optional objective (max ${SEARCH_LIMITS.objectiveChars} characters).`;

export interface LibrarianSearchRequest {
  query: string;
  limit?: number;
  objective?: string;
}

/** Strict at the transport and backend boundaries. Only the final backend fills a missing limit. */
export function normalizeSearchRequest(value: unknown): LibrarianSearchRequest | undefined {
  const input = asRecord(value);
  if (!input || !Object.keys(input).every((key) => key === "query" || key === "limit" || key === "objective")) return undefined;
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (!query || query.length > SEARCH_LIMITS.queryChars) return undefined;
  const request: LibrarianSearchRequest = { query };
  const { limit, objective } = input;
  if (limit !== undefined) {
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < SEARCH_LIMITS.min || limit > SEARCH_LIMITS.max) return undefined;
    request.limit = limit;
  }
  if (objective !== undefined) {
    if (typeof objective !== "string") return undefined;
    const trimmed = objective.trim();
    if (trimmed.length > SEARCH_LIMITS.objectiveChars) return undefined;
    if (trimmed) request.objective = trimmed;
  }
  return request;
}
