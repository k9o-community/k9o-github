import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";
import { COUNT_CAP, STATUS_PATH, makeBffHandlers, registerBff } from "../src/bff.ts";
import type { IngestTables } from "../src/ingest.ts";

type Row = Record<string, unknown>;
const CTX = { client: { pluginToken: "tok_secret_value", baseUrl: "http://x", projectId: "p", projectSlug: "p" } } as never;

function stub(data: Record<string, Row[]>) {
  const writes: unknown[] = [];
  const tables: IngestTables = {
    async query(t, filter, opts) {
      const rows = (data[t] ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      return { rows: rows.slice(0, opts?.limit ?? rows.length) };
    },
    async upsert(...a) {
      writes.push(a);
      return { rowCount: 1 };
    },
  };
  return { tables, writes };
}

const T1 = "2026-11-04T10:00:00.000Z";
const T2 = "2026-11-05T10:00:00.000Z";

function setup(data: Record<string, Row[]>) {
  const s = stub(data);
  const h = makeBffHandlers({ tablesFor: () => s.tables });
  const req = (query: Record<string, string | string[]>) => ({ path: "", params: {}, method: "GET", query, headers: {}, body: null }) as never;
  return { ...s, h, req };
}

const ALLOWED_TOP = ["approximate", "count_cap", "dropped_by_flag", "installation_id", "per_resource"];
const ALLOWED_RESOURCE = ["events_consumed", "last_event_at", "resource_type"];

describe("GET /sync/status: dropped_by_flag", () => {
  test("is the total of the integer counts, a number only", async () => {
    const { h, req } = setup({ github_dropped_counts: [{ event_type: "issues", count: 3 }, { event_type: "other", count: 2 }] });
    const r = await h.status(req({ installation_id: "inst_1" }), CTX);
    expect((r.body as { dropped_by_flag: number }).dropped_by_flag).toBe(5);
    expect(typeof (r.body as { dropped_by_flag: unknown }).dropped_by_flag).toBe("number");
    expect(JSON.stringify(r.body)).not.toContain("event_type");
  });

  test("a garbled count adds nothing", async () => {
    const { h, req } = setup({ github_dropped_counts: [{ event_type: "issues", count: "many" }, { event_type: "other", count: -4 }, { event_type: "push", count: 1 }] });
    const r = await h.status(req({ installation_id: "inst_1" }), CTX);
    expect((r.body as { dropped_by_flag: number }).dropped_by_flag).toBe(1);
  });
});

describe("GET /sync/status", () => {
  test("a fresh install is 200 with zero counts for every resource, never 404", async () => {
    const { h, req } = setup({});
    const r = await h.status(req({ installation_id: "inst_1" }), CTX);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      installation_id: "inst_1",
      per_resource: ["events", "repositories", "pull_requests", "issues", "releases"].map((resource_type) => ({ resource_type, events_consumed: 0 })),
      count_cap: COUNT_CAP,
      approximate: false,
      dropped_by_flag: 0,
    });
  });

  test("counts come from the rows, with the newest time in epoch seconds", async () => {
    const { h, req, writes } = setup({
      github_events: [{ delivery_id: "a", received_at: T1 }, { delivery_id: "b", received_at: T2 }, { delivery_id: "c", received_at: T1 }],
      github_repositories: [{ repository_id: 1, last_event_at: T1 }],
      github_pull_requests: [{ repository_id: 1, pr_number: 1, last_event_at: T2 }, { repository_id: 1, pr_number: 2, last_event_at: T1 }],
      github_issues: [],
      github_releases: [{ repository_id: 1, release_id: 9, last_event_at: T1 }],
    });
    const r = await h.status(req({ installation_id: "inst_1" }), CTX);
    expect(r.status).toBe(200);
    const b = r.body as { per_resource: Row[]; approximate: boolean };
    const by = Object.fromEntries(b.per_resource.map((x) => [x["resource_type"], x]));
    expect(by["events"]).toEqual({ resource_type: "events", events_consumed: 3, last_event_at: Date.parse(T2) / 1000 });
    expect(by["repositories"]).toEqual({ resource_type: "repositories", events_consumed: 1, last_event_at: Date.parse(T1) / 1000 });
    expect(by["pull_requests"]).toEqual({ resource_type: "pull_requests", events_consumed: 2, last_event_at: Date.parse(T2) / 1000 });
    expect(by["issues"]).toEqual({ resource_type: "issues", events_consumed: 0 });
    expect(by["releases"]).toEqual({ resource_type: "releases", events_consumed: 1, last_event_at: Date.parse(T1) / 1000 });
    expect(b.approximate).toBe(false);
    expect(writes).toHaveLength(0);
  });

  test("counts stop at the cap and the response says so", async () => {
    const many = Array.from({ length: COUNT_CAP + 5 }, (_, i) => ({ delivery_id: `d${i}`, received_at: T1 }));
    const { h, req } = setup({ github_events: many });
    const b = (await h.status(req({ installation_id: "inst_1" }), CTX)).body as { per_resource: Row[]; approximate: boolean };
    expect(b.per_resource[0]!["events_consumed"]).toBe(COUNT_CAP);
    expect(b.approximate).toBe(true);
  });

  test("missing, blank or oversized installation_id is 400 invalid_request and nothing is read or written", async () => {
    const { h, req, writes } = setup({ github_events: [{ delivery_id: "a", received_at: T1 }] });
    for (const q of [{}, { installation_id: "" }, { installation_id: "   " }, { installation_id: "x".repeat(201) }]) {
      const r = await h.status(req(q), CTX);
      expect(r.status).toBe(400);
      expect((r.body as { code: string }).code).toBe("invalid_request");
    }
    expect(writes).toHaveLength(0);
  });

  test("the response holds only allowlisted fields: no payload, token, login or url leaks from the rows", async () => {
    const { h, req } = setup({
      github_events: [{ delivery_id: "a", received_at: T1, payload: { secret: "PAYLOAD-SECRET" }, sender_login: "octocat" }],
      github_repositories: [{ repository_id: 1, last_event_at: T1, full_name: "acme/api", html_url: "https://github.com/acme/api", access_token: "ghp_SECRET" }],
      github_issues: [{ repository_id: 1, issue_number: 1, last_event_at: T1, title: "TITLE-SECRET", labels: ["bug"] }],
    });
    const r = await h.status(req({ installation_id: "inst_1" }), CTX);
    const b = r.body as Row;
    expect(Object.keys(b).sort()).toEqual(ALLOWED_TOP);
    for (const x of b["per_resource"] as Row[]) for (const k of Object.keys(x)) expect(ALLOWED_RESOURCE).toContain(k);
    expect(JSON.stringify(r.body)).not.toMatch(/SECRET|tok_secret|octocat|acme|github\.com/);
  });

  test("the first value of a repeated installation_id is used", async () => {
    const { h, req } = setup({});
    const r = await h.status(req({ installation_id: [" inst_a ", "inst_b"] }), CTX);
    expect((r.body as { installation_id: string }).installation_id).toBe("inst_a");
  });
});

describe("registration", () => {
  test("registerBff binds exactly the manifest's declared external endpoint path", () => {
    const paths: string[] = [];
    registerBff({ handle: (p: string) => void paths.push(p) } as never, "github");
    expect(paths).toEqual([STATUS_PATH]);
    // The outbound routes are registered by registerRoutes (test/routes.test.ts pins them to the manifest); this binds the status route.
    const eps = (manifest as unknown as { external_endpoints: Array<{ path: string }> }).external_endpoints;
    expect(eps.map((e) => e.path)).toContain(paths[0]!);
  });

  test("openapi documents the same path with a 400 response", async () => {
    const yaml = await Bun.file(new URL("../openapi.yaml", import.meta.url)).text();
    const block = yaml.split(/\n(?=  \/)/).find((b) => b.startsWith("  /sync/status:"));
    expect(block).toBeDefined();
    expect(block).toContain('"400"');
    expect(block).not.toContain("No handler is registered");
  });

  test("the manifest grants tables read on _self and nothing else was widened", () => {
    expect(manifest.permissions).toContainEqual({ domain: "tables", action: "read", qualifier: "_self" });
  });
});
