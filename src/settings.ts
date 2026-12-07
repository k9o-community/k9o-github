/**
 * k9o-github: the install's own settings and how a read of them is judged. A request body never supplies one of them.
 *
 * The read itself (`GET /@<project>/extensions/<slug>/config`, function/config-reader.ts) fails closed: any non-200 answer,
 * malformed or missing value, timeout or `needsReview` is `undefined`, and the caller refuses. There is no fallback to the
 * declared default.
 */

/** The event types the `enabled_event_types` setting may list. */
export const EVENT_TYPES = ["push", "repository", "pull_request", "pull_request_review", "issues", "issue_comment", "release", "workflow_run"] as const;
export type EventTypeName = (typeof EVENT_TYPES)[number];

/** The declared defaults. Shown to the operator by the Console; never used when a read fails. */
export const DEFAULT_ENABLED_EVENT_TYPES: readonly EventTypeName[] = ["push", "pull_request", "issues", "release"];
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 60;
/** The bounds of `outbound_api_rate_limit_per_minute`; -1 means no ceiling. */
export const RATE_LIMIT_MIN = 1;
export const RATE_LIMIT_MAX = 100_000;

export type InstallSettings = {
  readonly workflowDispatchEnabled: boolean;
  readonly enabledEventTypes: readonly string[];
  /** -1 = no ceiling. */
  readonly outboundApiRateLimitPerMinute: number;
};

export interface SettingsReader {
  read(): Promise<InstallSettings | undefined>;
}

/** The settings in an answer's `values`, or `undefined` when any one is missing or out of its declared bounds. */
export function parseSettings(v: Record<string, unknown>): InstallSettings | undefined {
  const flag = v["workflow_dispatch_enabled"];
  const types = v["enabled_event_types"];
  const rate = v["outbound_api_rate_limit_per_minute"];
  if (typeof flag !== "boolean") return undefined;
  if (!Array.isArray(types) || types.length > EVENT_TYPES.length || !types.every((t) => typeof t === "string" && (EVENT_TYPES as readonly string[]).includes(t))) return undefined;
  if (typeof rate !== "number" || !Number.isInteger(rate) || !(rate === -1 || (rate >= RATE_LIMIT_MIN && rate <= RATE_LIMIT_MAX))) return undefined;
  return { workflowDispatchEnabled: flag, enabledEventTypes: [...(types as string[])], outboundApiRateLimitPerMinute: rate };
}
