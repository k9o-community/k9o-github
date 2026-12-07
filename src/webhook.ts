/**
 * k9o-github — webhook receiver.
 *
 * The platform gateway verifies the inbound signature (scheme `github-hmac-sha256`,
 * header `X-Hub-Signature-256`) BEFORE dispatch; this extension never holds the
 * signing secret and performs no verification. handleWebhook is only reachable
 * for a delivery the gateway has verified.
 *
 * GitHub's scheme has no signed timestamp, so a byte-identical replay verifies
 * again. Handling is therefore idempotent, keyed on `sha256:<hex>` of the signed
 * raw body (`eventId`) — never on a header.
 *
 * Event type is on the `X-GitHub-Event` header (not in the body):
 *   "push" | "pull_request" | "issues" | "release" | ...
 *
 * `X-GitHub-Delivery` (UUID) is NOT signed: informational `deliveryId` only.
 *
 * Body sub-action ("opened" / "closed" / "merged" / ...) is on `body.action`
 * for events that have lifecycle states (pull_request, issues, release, etc.).
 */

export type GithubEventType =
  | "push"
  | "pull_request"
  | "pull_request_review"
  | "issues"
  | "issue_comment"
  | "release"
  | "workflow_run"
  | "check_run"
  | "star"
  | "ping"
  | "unknown";

export type NormalisedEvent = {
  eventType: GithubEventType;
  /** Sub-action on lifecycle events (opened / closed / merged / created / submitted / ...) */
  action: string;
  /**
   * Idempotency key: `sha256:<hex>` of the SIGNED raw body. Never derived from a header
   * (X-GitHub-Delivery is unsigned, so a replay with a fresh header must not bypass dedupe).
   */
  eventId: string;
  /** X-GitHub-Delivery, for tracing only. UNSIGNED: never use as identity or dedupe key. */
  deliveryId: string;
  /** Repository full name (e.g. "acme/api") — derived from payload.repository.full_name */
  repositoryFullName: string;
  /** Repository numeric ID — stable across renames */
  repositoryId: number;
  /** Sender login (the user who triggered the event) */
  senderLogin: string;
  /** Raw event payload — preserved verbatim for the event ledger */
  payload: Record<string, unknown>;
  receivedAtMs: number;
};

const KNOWN_EVENT_TYPES = new Set<string>([
  "push",
  "pull_request",
  "pull_request_review",
  "issues",
  "issue_comment",
  "release",
  "workflow_run",
  "check_run",
  "star",
  "ping",
]);

/** sha256 of a string, lower-case hex. */
export async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * normaliseWebhook — convert a gateway-verified webhook into a NormalisedEvent.
 *
 * Event type comes from the `X-GitHub-Event` header; sub-action from the
 * body's `action` field; `eventId` is the caller-computed signed-body hash;
 * `deliveryId` is the unsigned `X-GitHub-Delivery` header (tracing only).
 */
export function normaliseWebhook(
  eventHeader: string | undefined,
  deliveryHeader: string | undefined,
  body: Record<string, unknown>,
  eventId: string,
): NormalisedEvent {
  const headerTrim = (eventHeader ?? "").trim();
  const eventType: GithubEventType = (KNOWN_EVENT_TYPES.has(headerTrim) ? headerTrim : "unknown") as GithubEventType;

  const repo = body["repository"] as Record<string, unknown> | undefined;
  const sender = body["sender"] as Record<string, unknown> | undefined;

  return {
    eventType,
    action: String(body["action"] ?? ""),
    eventId,
    deliveryId: String(deliveryHeader ?? ""),
    repositoryFullName: String(repo?.["full_name"] ?? ""),
    repositoryId: Number(repo?.["id"] ?? 0),
    senderLogin: String(sender?.["login"] ?? ""),
    payload: body,
    receivedAtMs: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Entity extractors — pull row shapes for materialised view inserts
// ---------------------------------------------------------------------------

export type RepositoryRow = {
  repositoryId: number;
  fullName: string;
  ownerLogin: string;
  ownerType: string; // "User" | "Organization"
  isPrivate: boolean;
  defaultBranch: string;
  description: string;
  htmlUrl: string;
  pushedAtSeconds: number;
  lastEventAtMs: number;
};

export function extractRepositoryRow(event: NormalisedEvent): RepositoryRow | null {
  const r = event.payload["repository"] as Record<string, unknown> | undefined;
  if (!r) return null;
  const owner = r["owner"] as Record<string, unknown> | undefined;
  return {
    repositoryId: Number(r["id"] ?? 0),
    fullName: String(r["full_name"] ?? ""),
    ownerLogin: String(owner?.["login"] ?? ""),
    ownerType: String(owner?.["type"] ?? "User"),
    isPrivate: Boolean(r["private"]),
    defaultBranch: String(r["default_branch"] ?? "main"),
    description: String(r["description"] ?? ""),
    htmlUrl: String(r["html_url"] ?? ""),
    pushedAtSeconds: parseIsoToSeconds(r["pushed_at"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

export type PullRequestRow = {
  repositoryId: number;
  prNumber: number;
  globalId: number;
  state: string;        // "open" | "closed"
  merged: boolean;
  title: string;
  authorLogin: string;
  headRef: string;
  baseRef: string;
  htmlUrl: string;
  createdAtSeconds: number;
  updatedAtSeconds: number;
  lastEventAtMs: number;
};

export function extractPullRequestRow(event: NormalisedEvent): PullRequestRow | null {
  if (event.eventType !== "pull_request" && event.eventType !== "pull_request_review") return null;
  const pr = event.payload["pull_request"] as Record<string, unknown> | undefined;
  const repo = event.payload["repository"] as Record<string, unknown> | undefined;
  if (!pr || !repo) return null;
  const user = pr["user"] as Record<string, unknown> | undefined;
  const head = pr["head"] as Record<string, unknown> | undefined;
  const base = pr["base"] as Record<string, unknown> | undefined;
  return {
    repositoryId: Number(repo["id"] ?? 0),
    prNumber: Number(pr["number"] ?? 0),
    globalId: Number(pr["id"] ?? 0),
    state: String(pr["state"] ?? "open"),
    merged: Boolean(pr["merged"]),
    title: String(pr["title"] ?? ""),
    authorLogin: String(user?.["login"] ?? ""),
    headRef: String(head?.["ref"] ?? ""),
    baseRef: String(base?.["ref"] ?? ""),
    htmlUrl: String(pr["html_url"] ?? ""),
    createdAtSeconds: parseIsoToSeconds(pr["created_at"]),
    updatedAtSeconds: parseIsoToSeconds(pr["updated_at"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

export type IssueRow = {
  repositoryId: number;
  issueNumber: number;
  globalId: number;
  state: string;        // "open" | "closed"
  title: string;
  authorLogin: string;
  htmlUrl: string;
  labels: string[];
  createdAtSeconds: number;
  updatedAtSeconds: number;
  lastEventAtMs: number;
};

export function extractIssueRow(event: NormalisedEvent): IssueRow | null {
  if (event.eventType !== "issues" && event.eventType !== "issue_comment") return null;
  const iss = event.payload["issue"] as Record<string, unknown> | undefined;
  const repo = event.payload["repository"] as Record<string, unknown> | undefined;
  if (!iss || !repo) return null;
  // Pull requests appear in issues too (GitHub legacy) — skip them
  if (iss["pull_request"] !== undefined) return null;
  const user = iss["user"] as Record<string, unknown> | undefined;
  const labelsRaw = iss["labels"];
  const labels = Array.isArray(labelsRaw)
    ? labelsRaw
        .map((l) => (l as Record<string, unknown>)?.["name"])
        .filter((n) => typeof n === "string")
        .map((n) => String(n))
    : [];
  return {
    repositoryId: Number(repo["id"] ?? 0),
    issueNumber: Number(iss["number"] ?? 0),
    globalId: Number(iss["id"] ?? 0),
    state: String(iss["state"] ?? "open"),
    title: String(iss["title"] ?? ""),
    authorLogin: String(user?.["login"] ?? ""),
    htmlUrl: String(iss["html_url"] ?? ""),
    labels,
    createdAtSeconds: parseIsoToSeconds(iss["created_at"]),
    updatedAtSeconds: parseIsoToSeconds(iss["updated_at"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

export type ReleaseRow = {
  repositoryId: number;
  releaseId: number;
  tagName: string;
  name: string;
  draft: boolean;
  prerelease: boolean;
  authorLogin: string;
  htmlUrl: string;
  publishedAtSeconds: number;
  lastEventAtMs: number;
};

export function extractReleaseRow(event: NormalisedEvent): ReleaseRow | null {
  if (event.eventType !== "release") return null;
  const rel = event.payload["release"] as Record<string, unknown> | undefined;
  const repo = event.payload["repository"] as Record<string, unknown> | undefined;
  if (!rel || !repo) return null;
  const author = rel["author"] as Record<string, unknown> | undefined;
  return {
    repositoryId: Number(repo["id"] ?? 0),
    releaseId: Number(rel["id"] ?? 0),
    tagName: String(rel["tag_name"] ?? ""),
    name: String(rel["name"] ?? ""),
    draft: Boolean(rel["draft"]),
    prerelease: Boolean(rel["prerelease"]),
    authorLogin: String(author?.["login"] ?? ""),
    htmlUrl: String(rel["html_url"] ?? ""),
    publishedAtSeconds: parseIsoToSeconds(rel["published_at"]),
    lastEventAtMs: event.receivedAtMs,
  };
}

function parseIsoToSeconds(value: unknown): number {
  if (typeof value !== "string" || !value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}
