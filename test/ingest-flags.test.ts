/**
 * The `enabled_event_types` setting at the ingest: an unlisted event type is acknowledged and dropped, and the only write is an
 * integer count per event type. A setting that cannot be read throws before anything is written, so the gateway retries.
 */
import { describe, expect, test } from "bun:test";
import { DROPPED_TABLE, OTHER_EVENT_KEY, ingestWithSettings, type IngestTables } from "../src/ingest.ts";
import { configSettingsReader } from "../function/config-reader.ts";

type Row = Record<string, unknown>;

function fakeTables(opts: { failQuery?: boolean } = {}) {
  const store = new Map<string, Row[]>();
  const writes: Array<{ table: string; row: Row }> = [];
  const tables: IngestTables = {
    async upsert(name, row, o) {
      writes.push({ table: name, row });
      const rows = store.get(name) ?? [];
      const key = o?.conflictTarget ?? [];
      const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] === row[k]));
      if (i >= 0) rows[i] = row;
      else rows.push(row);
      store.set(name, rows);
      return { rowCount: 1 };
    },
    async query(name, filter) {
      if (opts.failQuery) throw new Error("db down");
      return { rows: (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v)) };
    },
  };
  return { tables, store, writes };
}

const issueBody = { action: "opened", issue: { id: 1, number: 7, state: "open", title: "T", html_url: "https://github.com/a/b/issues/7", labels: [], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }, repository: { id: 2, full_name: "a/b", private: false, default_branch: "main", html_url: "https://github.com/a/b", owner: { type: "Organization" } } };
const delivery = (event: string | undefined, obj: unknown = issueBody) => ({
  deliveryId: "gw",
  body: JSON.stringify(obj),
  json: obj,
  headers: event === undefined ? {} : { "X-GitHub-Event": event },
});
const enabled = (...t: string[]) => async () => t;

describe("ingestWithSettings", () => {
  test("a listed type is ingested as before", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestWithSettings(delivery("issues"), tables, enabled("issues"));
    expect(r).toMatchObject({ status: "applied", event_type: "issues" });
    expect(store.get("github_issues")?.length).toBe(1);
    expect(store.has(DROPPED_TABLE)).toBe(false);
  });

  test("an unlisted type is acknowledged and dropped: the only write is the integer count", async () => {
    const { tables, store, writes } = fakeTables();
    const r = await ingestWithSettings(delivery("issues"), tables, enabled("push"));
    expect(r).toEqual({ status: "dropped", event_type: "issues" });
    expect(writes).toEqual([{ table: DROPPED_TABLE, row: { event_type: "issues", count: 1 } }]);
    expect([...store.keys()]).toEqual([DROPPED_TABLE]);
  });

  test("the count is one row per event type, incremented, never a row per delivery", async () => {
    const { tables, store } = fakeTables();
    for (let i = 0; i < 3; i++) await ingestWithSettings(delivery("issues", { ...issueBody, n: i }), tables, enabled());
    await ingestWithSettings(delivery("release"), tables, enabled());
    expect(store.get(DROPPED_TABLE)).toEqual([{ event_type: "issues", count: 3 }, { event_type: "release", count: 1 }]);
  });

  test("an unknown or missing event label counts under `other`: the unsigned header cannot create rows", async () => {
    const { tables, store } = fakeTables();
    for (const label of ["x1", "x2", "star", undefined, "__proto__"]) await ingestWithSettings(delivery(label), tables, enabled("push"));
    expect(store.get(DROPPED_TABLE)).toEqual([{ event_type: OTHER_EVENT_KEY, count: 5 }]);
  });

  test("an event type outside the eight is dropped when it is not listed", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestWithSettings(delivery("star"), tables, enabled("push"));
    expect(r.status).toBe("dropped");
    expect(store.has("github_events")).toBe(false);
  });

  test("settings that cannot be read throw before anything is written", async () => {
    const { tables, writes } = fakeTables();
    await expect(ingestWithSettings(delivery("issues"), tables, async () => undefined)).rejects.toThrow(/settings_unavailable/);
    await expect(ingestWithSettings(delivery("issues"), tables, async () => { throw new Error("x"); })).rejects.toThrow();
    expect(writes).toEqual([]);
  });

  test("a count that cannot be written throws, so the gateway retries", async () => {
    const { tables } = fakeTables({ failQuery: true });
    await expect(ingestWithSettings(delivery("issues"), tables, enabled())).rejects.toThrow();
  });
});

describe("the settings read (function/config-reader.ts)", () => {
  const client = { baseUrl: "https://api.example.test", projectSlug: "p", extensionSlug: "github", pluginToken: "tok" };
  const values = { workflow_dispatch_enabled: true, enabled_event_types: ["push", "issues"], outbound_api_rate_limit_per_minute: 30 };
  const reader = (res: { status: number; body?: unknown } | Error, seen: string[] = []) =>
    configSettingsReader(client, (async (url: string) => {
      seen.push(url);
      if (res instanceof Error) throw res;
      return { status: res.status, json: async () => res.body };
    }) as never);

  test("a 200 with all three values is read from the install's own config route", async () => {
    const seen: string[] = [];
    expect(await reader({ status: 200, body: { data: { values } } }, seen).read()).toEqual({ workflowDispatchEnabled: true, enabledEventTypes: ["push", "issues"], outboundApiRateLimitPerMinute: 30 });
    expect(seen).toEqual(["https://api.example.test/@p/extensions/github/config"]);
  });

  test("every failure is unreadable: non-200, needsReview, a missing value, a throw", async () => {
    for (const res of [
      { status: 500 }, { status: 404, body: {} }, { status: 200, body: { data: { values, needsReview: true } } },
      { status: 200, body: { data: { values: { ...values, enabled_event_types: undefined } } } }, { status: 200, body: {} }, { status: 200, body: { data: null } },
      new Error("net"),
    ]) expect(await reader(res as never).read()).toBeUndefined();
  });
});
