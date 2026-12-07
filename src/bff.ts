/**
 * github: BFF handler for the Console iframe: `GET /sync/status?installation_id=`.
 *
 * The handler calls no GitHub API and touches no credential. It counts rows in the extension's own tables
 * (`github_events` and the four materialised tables) and reports the newest `received_at` / `last_event_at` of each,
 * plus `dropped_by_flag`, the total of the integer counts in `github_dropped_counts`.
 * The response is built field by field from an allowlist: row contents (payloads, titles, labels, URLs) are never copied.
 * Query strings are never logged.
 *
 * Counts are approximate by construction: `tables.query` has no count and returns at most 1000 rows, so each count is
 * the number of rows read, capped at `COUNT_CAP`. The response carries `count_cap` and `approximate` (true when any
 * count reached the cap), so a reader knows a 1000 means "1000 or more".
 *
 * There is no backfill and no sync cycle in this extension, so `backfillStatus`, `lastCursor`, `lastSyncStartedAt`
 * and `lastSyncCompletedAt` are absent. A project that has received nothing gets 200 with zero counts, never 404.
 */
import type { BffHandler, BffNamespace } from "@k9o/extension-runtime";
import { createExtensionClient } from "@k9o/extension-runtime";
import { DROPPED_TABLE, type IngestTables } from "./ingest.ts";

export const STATUS_PATH = "/sync/status";

/** A count never reads more than this many rows per query. */
export const COUNT_CAP = 1000;
const MAX_ID_LENGTH = 200;

/** Resource type shown on the page, the table it counts and the column that holds its newest time. */
const RESOURCES: ReadonlyArray<{ resource_type: string; table: string; timeColumn: string }> = [
  { resource_type: "events", table: "github_events", timeColumn: "received_at" },
  { resource_type: "repositories", table: "github_repositories", timeColumn: "last_event_at" },
  { resource_type: "pull_requests", table: "github_pull_requests", timeColumn: "last_event_at" },
  { resource_type: "issues", table: "github_issues", timeColumn: "last_event_at" },
  { resource_type: "releases", table: "github_releases", timeColumn: "last_event_at" },
];

function reply(status: number, code: string, message: string) {
  return { status, body: { code, message } };
}

function firstQuery(v: string | string[] | undefined): string {
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" ? s.trim() : "";
}

/** Whole epoch seconds, or undefined when the value is not a usable time. */
function epochSeconds(v: unknown): number | undefined {
  if (typeof v !== "string" && typeof v !== "number") return undefined;
  const ms = typeof v === "number" ? v : Date.parse(v);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : undefined;
}

export type ResourceStatus = { resource_type: string; events_consumed: number; last_event_at?: number };

export type StatusBody = {
  installation_id: string;
  per_resource: ResourceStatus[];
  count_cap: number;
  approximate: boolean;
  /** Deliveries acknowledged and dropped because their event type is not in the install's `enabled_event_types`. A number only. */
  dropped_by_flag: number;
};

export type BffDeps = {
  /** Builds the tables client for one dispatch from its `ctx.client`. */
  tablesFor: (ctx: Parameters<BffHandler>[1]) => IngestTables;
};

export function makeBffHandlers(deps: BffDeps): { status: BffHandler } {
  const status: BffHandler = async (req, ctx) => {
    const id = firstQuery(req.query["installation_id"]);
    if (id === "") return reply(400, "invalid_request", "installation_id is required.");
    if (id.length > MAX_ID_LENGTH) return reply(400, "invalid_request", "installation_id is too long.");
    const tables = deps.tablesFor(ctx);

    let approximate = false;
    const per_resource: ResourceStatus[] = [];
    for (const r of RESOURCES) {
      const { rows } = await tables.query(r.table, {}, { limit: COUNT_CAP });
      if (rows.length >= COUNT_CAP) approximate = true;
      let newest: number | undefined;
      for (const row of rows) {
        const t = epochSeconds(row[r.timeColumn]);
        if (t !== undefined && (newest === undefined || t > newest)) newest = t;
      }
      const out: ResourceStatus = { resource_type: r.resource_type, events_consumed: Math.min(rows.length, COUNT_CAP) };
      if (newest !== undefined) out.last_event_at = newest;
      per_resource.push(out);
    }

    // One row per event type (at most nine), each an integer count: the total is the one number the page shows.
    const dropped = await tables.query(DROPPED_TABLE, {}, { limit: 100 });
    let dropped_by_flag = 0;
    for (const row of dropped.rows) {
      const n = Number(row["count"]);
      if (Number.isSafeInteger(n) && n > 0) dropped_by_flag += n;
    }

    const body: StatusBody = { installation_id: id, per_resource, count_cap: COUNT_CAP, approximate, dropped_by_flag: Math.min(dropped_by_flag, Number.MAX_SAFE_INTEGER) };
    return { status: 200, body };
  };
  return { status };
}

/** Registers the Console BFF handlers. The path is exactly the manifest's declared external endpoint. */
export function registerBff(bff: BffNamespace, extensionSlug: string): void {
  const { status } = makeBffHandlers({
    tablesFor: (ctx) =>
      createExtensionClient({
        context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? extensionSlug },
      }).tables,
  });
  bff.handle(STATUS_PATH, status);
}
