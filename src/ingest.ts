/**
 * ingestDelivery — the stateless webhook ingest the packaged function runs.
 *
 * Reached only for a delivery the platform gateway already verified
 * (`webhook_ingress[signature_scheme=github-hmac-sha256]`); no signature is
 * checked and no signing secret is read here. The function holds no install
 * state and no module state: everything it needs is in the delivery and the
 * per-dispatch client's `tables`.
 *
 * Idempotency (gateway delivery is at-least-once, a throw is retried):
 *   - the key is `sha256:<hex>` of the signed raw body, the key of
 *     the retired token-era handler, kept so existing ledger rows still dedupe. `X-GitHub-Delivery` (unsigned) and the gateway's
 *     `deliveryId` are trace-only and never a key;
 *   - the ledger row in `github_events` (its `delivery_id` column holds the
 *     body hash) is written LAST, so a retry after a partial failure finds no
 *     ledger row and re-applies the entity upserts, which are idempotent on
 *     their primary keys;
 *   - a retry after full success finds the ledger row and returns `duplicate`.
 *
 * Not guaranteed here: ordering. GitHub does not order deliveries and entity
 * upserts are last-write-wins.
 *
 * Differences from `materialiseEvent` (src/materialise.ts), deliberate:
 *   - ledger row last (materialiseEvent writes it first, so a crash between
 *     the ledger write and the entity writes would make the replay a no-op);
 *   - no `_state` "extension not installed" gate: a function process is
 *     stateless and may start cold.
 */
import { EVENT_TYPES } from "./settings.ts";
import {
  extractIssueRow,
  extractPullRequestRow,
  extractReleaseRow,
  extractRepositoryRow,
  normaliseWebhook,
  sha256Hex,
  type NormalisedEvent,
} from "./webhook.ts";

/** The slice of `k9o.tables` this ingest uses (structural, so tests inject a fake). */
export type IngestTables = {
  upsert(
    tableName: string,
    row: Record<string, unknown>,
    opts?: { conflictTarget?: string[] },
  ): Promise<{ rowCount: number }>;
  query(
    tableName: string,
    filter?: Record<string, unknown>,
    opts?: { limit?: number },
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type IngestDelivery = {
  deliveryId: string;
  body: string;
  json?: unknown;
  headers?: Record<string, string | string[] | undefined> | undefined;
};

export type IngestResult =
  | { status: "applied"; event_id: string; event_type: string; tables_written: string[] }
  | { status: "dropped"; event_type: string }
  | { status: "duplicate"; event_id: string }
  | { status: "ignored"; reason: string };

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseBody(delivery: IngestDelivery): Record<string, unknown> | null {
  if (isObject(delivery.json)) return delivery.json;
  try {
    const parsed: unknown = JSON.parse(delivery.body);
    if (isObject(parsed)) return parsed;
  } catch {
    // fall through: a signed body that is not a JSON object is acknowledged and ignored
  }
  return null;
}

/** Case-insensitive header lookup (the gateway may forward any casing). */
function header(headers: IngestDelivery["headers"], name: string): string | undefined {
  if (!headers) return undefined;
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== want) continue;
    return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

/**
 * `X-GitHub-Event` is forwarded by the gateway but is NOT signed (GitHub signs the body only), so a
 * replayed signed body could arrive under another event label. An event is materialised only when
 * the payload has the shape its label implies; otherwise it is ledgered as `unknown` and nothing else
 * is written.
 */
export function payloadMatchesEventType(eventType: string, body: Record<string, unknown>): boolean {
  switch (eventType) {
    case "pull_request":
    case "pull_request_review":
      return isObject(body["pull_request"]) && isObject(body["repository"]);
    case "issues":
      return isObject(body["issue"]) && isObject(body["repository"]);
    case "issue_comment":
      return isObject(body["issue"]) && isObject(body["comment"]) && isObject(body["repository"]);
    case "release":
      return isObject(body["release"]) && isObject(body["repository"]);
    default:
      return true;
  }
}

/**
 * First returned row whose every filter column strictly equals the requested value, else null.
 * Tolerates a gateway that ignores the filter (it can only miss a duplicate, never invent one); a missed
 * duplicate is harmless because entity upserts are idempotent. Key columns here are TEXT, so no coercion.
 */
export function rowWithKey(
  rows: Array<Record<string, unknown>>,
  filter: Record<string, unknown>,
): Record<string, unknown> | null {
  const entries = Object.entries(filter);
  return rows.find((r) => entries.every(([k, v]) => r[k] === v)) ?? null;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export async function ingestDelivery(
  delivery: IngestDelivery,
  tables: IngestTables,
  nowMs: number = Date.now(),
): Promise<IngestResult> {
  const body = parseBody(delivery);
  if (body === null) return { status: "ignored", reason: "body is not a JSON object" };

  // Dedupe on the signed bytes, never on an unsigned header or the gateway delivery id.
  const eventId = `sha256:${await sha256Hex(delivery.body)}`;
  const normalised = normaliseWebhook(
    header(delivery.headers, "x-github-event"),
    header(delivery.headers, "x-github-delivery"),
    body,
    eventId,
  );
  const labelled: NormalisedEvent = { ...normalised, receivedAtMs: nowMs };
  const event: NormalisedEvent = payloadMatchesEventType(labelled.eventType, body)
    ? labelled
    : { ...labelled, eventType: "unknown" };

  const ledgerKey = { delivery_id: eventId };
  const seen = await tables.query("github_events", ledgerKey, { limit: 1 });
  if (rowWithKey(seen.rows, ledgerKey) !== null) return { status: "duplicate", event_id: eventId };

  const written: string[] = [];
  const stamp = iso(nowMs);

  const repo = extractRepositoryRow(event);
  if (repo !== null) {
    await tables.upsert(
      "github_repositories",
      {
        repository_id: repo.repositoryId,
        full_name: repo.fullName,
        owner_type: repo.ownerType,
        is_private: repo.isPrivate,
        default_branch: repo.defaultBranch,
        description: repo.description,
        html_url: repo.htmlUrl,
        pushed_at_seconds: repo.pushedAtSeconds,
        last_event_at: iso(repo.lastEventAtMs),
      },
      { conflictTarget: ["repository_id"] },
    );
    written.push("github_repositories");
  }

  const pr = extractPullRequestRow(event);
  if (pr !== null) {
    await tables.upsert(
      "github_pull_requests",
      {
        repository_id: pr.repositoryId,
        pr_number: pr.prNumber,
        global_id: pr.globalId,
        state: pr.state,
        merged: pr.merged,
        title: pr.title,
        head_ref: pr.headRef,
        base_ref: pr.baseRef,
        html_url: pr.htmlUrl,
        created_at_seconds: pr.createdAtSeconds,
        updated_at_seconds: pr.updatedAtSeconds,
        last_event_at: iso(pr.lastEventAtMs),
      },
      { conflictTarget: ["repository_id", "pr_number"] },
    );
    written.push("github_pull_requests");
  }

  const issue = extractIssueRow(event);
  if (issue !== null) {
    await tables.upsert(
      "github_issues",
      {
        repository_id: issue.repositoryId,
        issue_number: issue.issueNumber,
        global_id: issue.globalId,
        state: issue.state,
        title: issue.title,
        html_url: issue.htmlUrl,
        labels: issue.labels,
        created_at_seconds: issue.createdAtSeconds,
        updated_at_seconds: issue.updatedAtSeconds,
        last_event_at: iso(issue.lastEventAtMs),
      },
      { conflictTarget: ["repository_id", "issue_number"] },
    );
    written.push("github_issues");
  }

  const release = extractReleaseRow(event);
  if (release !== null) {
    await tables.upsert(
      "github_releases",
      {
        repository_id: release.repositoryId,
        release_id: release.releaseId,
        tag_name: release.tagName,
        name: release.name,
        draft: release.draft,
        prerelease: release.prerelease,
        html_url: release.htmlUrl,
        published_at_seconds: release.publishedAtSeconds,
        last_event_at: iso(release.lastEventAtMs),
      },
      { conflictTarget: ["repository_id", "release_id"] },
    );
    written.push("github_releases");
  }

  // The ledger row is the dedupe marker and goes last.
  await tables.upsert(
    "github_events",
    {
      delivery_id: eventId,
      event_type: event.eventType,
      action: event.action,
      repository_id: event.repositoryId,
      payload: ledgerPayload(event.eventType, event.action, event.payload),
      received_at: stamp,
    },
    { conflictTarget: ["delivery_id"] },
  );
  written.push("github_events");

  return { status: "applied", event_id: eventId, event_type: event.eventType, tables_written: written };
}

/**
 * What the dedupe ledger keeps of a delivery: ids and event names only, never the body. The body holds commit
 * author and committer emails and messages, private-repository issue, pull request and comment text, the sender
 * and the repository. The ledger is plain operational storage with no retention, and the entity tables keep the
 * fields they need themselves (the extractors read the in-memory payload, not this row).
 */
export function ledgerPayload(eventType: string, action: string, body: Record<string, unknown>): Record<string, unknown> {
  const obj = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});
  const idOf = (v: unknown): string | number | null =>
    typeof v === "number" || typeof v === "string" ? v : null;
  const repo = obj(body["repository"]);
  const issue = obj(body["issue"]);
  const pr = obj(body["pull_request"]);
  const release = obj(body["release"]);
  const numberOrId =
    idOf(pr["number"]) ?? idOf(issue["number"]) ?? idOf(release["id"]);
  return {
    event_type: eventType,
    action,
    repository_id: idOf(repo["id"]),
    number_or_id: numberOrId,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The `enabled_event_types` setting.

/** One row per event type: an integer count of deliveries acknowledged and dropped. No row per delivery, no content. */
export const DROPPED_TABLE = "github_dropped_counts";
/** The key for a label that is not one of the eight event types, so an unsigned header can never add a row per value. */
export const OTHER_EVENT_KEY = "other";

/** The install's enabled event types, or `undefined` when its settings could not be read. */
export type EnabledEventTypesReader = () => Promise<readonly string[] | undefined>;

/**
 * `ingestDelivery` behind the install's `enabled_event_types` setting. The gateway has already verified the signature; this
 * function holds no secret. An event type that is not listed is acknowledged and dropped: nothing is written to any table
 * except the integer count in `github_dropped_counts`. The type is the unsigned `X-GitHub-Event` label, because that is the
 * label the setting names. When the setting cannot be read this throws before anything is written, so the gateway retries.
 */
export async function ingestWithSettings(
  delivery: IngestDelivery,
  tables: IngestTables,
  readEnabled: EnabledEventTypesReader,
  nowMs: number = Date.now(),
): Promise<IngestResult> {
  const enabled = await readEnabled();
  if (enabled === undefined) throw new Error("settings_unavailable: the install settings could not be read; the delivery was not recorded");
  const label = header(delivery.headers, "x-github-event");
  if (label !== undefined && enabled.includes(label)) return ingestDelivery(delivery, tables, nowMs);

  const key = label !== undefined && (EVENT_TYPES as readonly string[]).includes(label) ? label : OTHER_EVENT_KEY;
  const { rows } = await tables.query(DROPPED_TABLE, { event_type: key }, { limit: 1 });
  const row = rowWithKey(rows, { event_type: key });
  const before = row === null ? 0 : Number(row["count"]);
  await tables.upsert(DROPPED_TABLE, { event_type: key, count: (Number.isInteger(before) && before >= 0 ? before : 0) + 1 }, { conflictTarget: ["event_type"] });
  return { status: "dropped", event_type: key };
}
