/**
 * k9o-github: the outbound routes, through the real `k9o.bff` namespace (what the invoke server dispatches a `bff` frame into).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createExtensionClient, type BffRequest, type DispatchContext } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { registerBff } from "../src/bff.ts";
import { credentialsFetch } from "../src/credentials.ts";
import { outboundCallPayload } from "../src/audit.ts";
import { CAPS } from "../src/outbound.ts";
import { ROUTES, registerRoutes, type AuditEvent, type RouteDeps } from "../src/routes.ts";
import { parseSettings, type InstallSettings } from "../src/settings.ts";

const NOW = Date.parse("2026-11-25T12:00:30.000Z");
const BUCKET = Math.floor(NOW / 60_000);
const ctx: DispatchContext = { kind: "bff", client: {} };
const ADMIN = { sub: "usr_1", roles: ["PROJECT_ADMIN"], org_id: "o", project_id: "p", request_id: "r" };
const SETTINGS: InstallSettings = { workflowDispatchEnabled: true, enabledEventTypes: ["push"], outboundApiRateLimitPerMinute: 60 };

type Sent = { url: string; init: { method: string; headers?: Record<string, string>; body?: string } };
const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

class KErr extends Error {
  constructor(readonly code: string, readonly context: Record<string, unknown> = {}) {
    super(code);
  }
}

function fakeTables(opts: { failQuery?: boolean; failUpsert?: boolean } = {}) {
  const store = new Map<number, number>();
  const log: string[] = [];
  return {
    store,
    log,
    tables: {
      async query(_t: string, f?: Record<string, unknown>) {
        log.push("query");
        if (opts.failQuery) throw new Error("db down");
        const b = Number(f?.["minute_bucket"]);
        return { rows: store.has(b) ? [{ minute_bucket: b, count: store.get(b) }] : [] };
      },
      async upsert(_t: string, row: Record<string, unknown>) {
        log.push("upsert");
        if (opts.failUpsert) throw new Error("db down");
        store.set(Number(row["minute_bucket"]), Number(row["count"]));
        return { rowCount: 1 };
      },
      async delete(_t: string, f: Record<string, unknown>) {
        log.push("delete");
        store.delete(Number(f["minute_bucket"]));
        return {};
      },
    },
  };
}

function mount(
  answers: Array<Response | Error> = [json(200, {})],
  o: { settings?: InstallSettings | undefined; tables?: ReturnType<typeof fakeTables>; audit?: (e: AuditEvent) => Promise<void> } = {},
) {
  const sent: Sent[] = [];
  let i = 0;
  const fetch = async (url: string, init: Sent["init"]): Promise<Response> => {
    sent.push({ url, init });
    const a = answers[Math.min(i++, answers.length - 1)]!;
    if (a instanceof Error) throw a;
    return a.clone();
  };
  const t = o.tables ?? fakeTables();
  const audits: AuditEvent[] = [];
  const settings = "settings" in o ? o.settings : SETTINGS;
  const deps: RouteDeps = {
    fetch,
    tables: t.tables,
    settings: { read: async () => settings },
    nowMs: () => NOW,
    audit: o.audit ?? (async (e) => void audits.push(e)),
  };
  const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
  registerRoutes(bff, ROUTES, () => deps);
  return { bff, sent, deps, t, audits };
}
type M = ReturnType<typeof mount>;

async function call(m: M, method: string, path: string, body: unknown = null, opts: { params?: Record<string, string>; query?: Record<string, string>; operator?: BffRequest["operator"] | null } = {}) {
  const operator = opts.operator === undefined ? ADMIN : opts.operator;
  const req: BffRequest = { path, params: opts.params ?? {}, method, query: opts.query ?? {}, headers: {}, body, ...(operator !== null ? { operator } : {}) };
  return m.bff.dispatch(req, ctx);
}
const errCode = (r: { body?: unknown }): string => (r.body as { error: { code: string } }).error.code;

const R = { owner: "acme", repo: "api" };
const PULL = { id: 11, number: 5, state: "open", html_url: "https://github.com/acme/api/pull/5", created_at: "2026-11-25T10:00:00Z", body: "SECRET BODY", user: { login: "someone" } };

// One case per route: how to call it, and what GitHub should see.
const CASES: Array<{ name: string; method: string; path: string; params?: Record<string, string>; body?: unknown; query?: Record<string, string>; gh: Response; url: string; ghMethod: string; ghBody?: unknown; status: number }> = [
  { name: "pulls.create", method: "POST", path: "/pulls", body: { ...R, title: "T", head: "feat", base: "main", body: "B", draft: true }, gh: json(201, PULL), url: "https://api.github.com/repos/acme/api/pulls", ghMethod: "POST", ghBody: { title: "T", head: "feat", base: "main", body: "B", draft: true }, status: 201 },
  { name: "pulls.merge", method: "POST", path: "/pulls/:number/merge", params: { number: "5" }, body: { ...R, merge_method: "squash", commit_title: "t" }, gh: json(200, { merged: true, sha: "a".repeat(40), message: "x" }), url: "https://api.github.com/repos/acme/api/pulls/5/merge", ghMethod: "PUT", ghBody: { merge_method: "squash", commit_title: "t" }, status: 200 },
  { name: "issues.create", method: "POST", path: "/issues", body: { ...R, title: "T", labels: ["bug"] }, gh: json(201, PULL), url: "https://api.github.com/repos/acme/api/issues", ghMethod: "POST", ghBody: { title: "T", labels: ["bug"] }, status: 201 },
  { name: "issues.comment", method: "POST", path: "/issues/:number/comments", params: { number: "5" }, body: { ...R, body: "hi" }, gh: json(201, { id: 3, html_url: "https://github.com/acme/api/issues/5#c3", created_at: "2026-11-25T10:00:00Z", body: "hi" }), url: "https://api.github.com/repos/acme/api/issues/5/comments", ghMethod: "POST", ghBody: { body: "hi" }, status: 201 },
  { name: "issues.close", method: "POST", path: "/issues/:number/close", params: { number: "5" }, body: { ...R, reason: "not_planned" }, gh: json(200, { ...PULL, state: "closed", closed_at: "2026-11-25T11:00:00Z" }), url: "https://api.github.com/repos/acme/api/issues/5", ghMethod: "PATCH", ghBody: { state: "closed", state_reason: "not_planned" }, status: 200 },
  { name: "releases.create", method: "POST", path: "/releases", body: { ...R, tag_name: "v1.0.0", name: "One", draft: true }, gh: json(201, { id: 9, draft: true, prerelease: false, html_url: "https://github.com/acme/api/releases/9", created_at: "2026-11-25T10:00:00Z", body: "notes" }), url: "https://api.github.com/repos/acme/api/releases", ghMethod: "POST", ghBody: { tag_name: "v1.0.0", name: "One", draft: true }, status: 201 },
  { name: "actions.dispatch", method: "POST", path: "/actions/dispatch", body: { ...R, workflow: "ci.yml", ref: "main", inputs: { a: "1" } }, gh: new Response(null, { status: 204 }), url: "https://api.github.com/repos/acme/api/actions/workflows/ci.yml/dispatches", ghMethod: "POST", ghBody: { ref: "main", inputs: { a: "1" } }, status: 200 },
  { name: "repos.list", method: "GET", path: "/repos", query: { owner: "acme", per_page: "50", page: "2" }, gh: json(200, [{ id: 1, full_name: "acme/api", private: true, html_url: "https://github.com/acme/api", description: "SECRET" }]), url: "https://api.github.com/orgs/acme/repos?type=all&per_page=50&page=2", ghMethod: "GET", status: 200 },
];

describe("the declared routes, openapi and the route table are one list", () => {
  const eps = (manifest.external_endpoints ?? []) as unknown as Array<{ method: string; path: string; auth: string; min_role?: string }>;
  const table = ROUTES.map((r) => `${r.method} ${r.path}`).sort();

  test("the manifest's endpoints are the status route plus exactly the ROUTES table", () => {
    expect(eps.map((e) => `${e.method} ${e.path}`).sort()).toEqual(["GET /sync/status", ...table].sort());
    expect(table).toEqual(
      ["POST /pulls", "POST /pulls/:number/merge", "POST /issues", "POST /issues/:number/comments", "POST /issues/:number/close", "POST /releases", "POST /actions/dispatch", "GET /repos"].sort(),
    );
  });

  test("openapi.yaml documents the same operations: the table, the status route and the webhook path", () => {
    const text = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
    const ops: string[] = [];
    let path = "";
    for (const line of text.split("\n")) {
      const p = /^ {2}(\/[^:]*):\s*$/.exec(line);
      if (p) path = p[1]!.replace(/\{(\w+)\}/g, ":$1");
      const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
      if (m && path !== "") ops.push(`${m[1]!.toUpperCase()} ${path}`);
    }
    expect(ops.sort()).toEqual([...table, "GET /sync/status", "POST /github"].sort());
  });

  test("the outbound routes are operator-jwt and PROJECT_ADMIN, on no webhook path", () => {
    for (const r of ROUTES) {
      const e = eps.find((x) => x.method === r.method && x.path === r.path);
      expect([r.path, e?.auth, e?.min_role]).toEqual([r.path, "operator-jwt", "PROJECT_ADMIN"]);
      expect(r.path.startsWith("/webhooks")).toBe(false);
    }
  });

  test("the bff registers exactly the declared paths", () => {
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerBff(bff, "github");
    registerRoutes(bff, ROUTES, () => mount().deps);
    expect([...bff.registeredPaths()].sort()).toEqual([...new Set(eps.map((e) => e.path))].sort());
  });

  test("the function registers the routes with the production wiring and the settings-gated ingest", () => {
    const main = readFileSync(new URL("../function/main.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(main).toContain("registerBff(");
    expect(main).toMatch(/registerRoutes\(\s*registry\.bff,\s*ROUTES,\s*makeDepsFor\(/);
    expect(main).toContain("ingestWithSettings(");
    expect(main).not.toMatch(/\bingestDelivery\(/);
  });

  test("the manifest names the role, the grant and the three settings, and no retired flag", () => {
    expect((manifest.requires ?? []).map((r) => [r.role, r.issuer, r.destination_hosts])).toEqual([["github-api", "github", ["api.github.com"]]]);
    expect(manifest.permissions.some((p) => p.domain === "egress" && p.action === "authenticated_send" && JSON.stringify(p.qualifier) === JSON.stringify(["github-api"]))).toBe(true);
    expect((manifest.install_config ?? []).map((c) => c.key).sort()).toEqual(["enabled_event_types", "outbound_api_rate_limit_per_minute", "workflow_dispatch_enabled"]);
    expect((manifest as { feature_flags?: unknown }).feature_flags).toBeUndefined();
    expect(manifest.version).toBe("1.5.3");
  });
});

describe("every route needs an operator with an admin role", () => {
  test("no operator is 401, an operator without the role is 403; nothing is sent or counted", async () => {
    for (const c of CASES) {
      const m = mount();
      const anon = await call(m, c.method, c.path, c.body, { params: c.params ?? {}, query: c.query ?? {}, operator: null });
      expect([c.name, anon.status, errCode(anon)]).toEqual([c.name, 401, "OPERATOR_REQUIRED"]);
      for (const roles of [[], ["PROJECT_VIEWER"], ["PROJECT_MEMBER", "PROJECT_EDITOR"]]) {
        const low = await call(m, c.method, c.path, c.body, { params: c.params ?? {}, query: c.query ?? {}, operator: { ...ADMIN, roles } });
        expect([c.name, low.status, errCode(low)]).toEqual([c.name, 403, "FORBIDDEN"]);
      }
      expect(m.sent.length).toBe(0);
      expect(m.t.log.length).toBe(0);
    }
  });

  test("PROJECT_ADMIN, ORG_ADMIN and ORG_OWNER pass the check", async () => {
    for (const roles of [["PROJECT_ADMIN"], ["ORG_ADMIN"], ["ORG_OWNER"]]) {
      const m = mount([json(201, PULL)]);
      expect((await call(m, "POST", "/issues", { ...R, title: "T" }, { operator: { ...ADMIN, roles } })).status).toBe(201);
    }
  });

  test("a method a path does not serve is 405", async () => {
    expect((await call(mount(), "GET", "/pulls")).status).toBe(405);
  });

  test("a body over 1 MiB is 413 before anything is sent", async () => {
    const m = mount();
    const r = await call(m, "POST", "/issues", { ...R, title: "T", body: "x".repeat(1024 * 1024 + 1) });
    expect([r.status, errCode(r)]).toEqual([413, "REQUEST_TOO_LARGE"]);
    expect(m.sent.length).toBe(0);
  });
});

describe("one GitHub call per route, built from the allowlist, answered from the allowlist", () => {
  for (const c of CASES) {
    test(`${c.method} ${c.path}`, async () => {
      const m = mount([c.gh]);
      const r = await call(m, c.method, c.path, c.body, { params: c.params ?? {}, query: c.query ?? {} });
      expect(r.status).toBe(c.status);
      expect(m.sent.length).toBe(1);
      expect(m.sent[0]?.url).toBe(c.url);
      expect(m.sent[0]?.init.method).toBe(c.ghMethod);
      expect(Object.keys(m.sent[0]?.init.headers ?? {}).map((k) => k.toLowerCase())).not.toContain("authorization");
      if (c.ghBody !== undefined) expect(JSON.parse(m.sent[0]?.init.body ?? "null")).toEqual(c.ghBody);
      else expect(m.sent[0]?.init.body).toBeUndefined();
      const out = JSON.stringify(r.body);
      for (const leaked of ["SECRET", "someone", "notes", "message", "description", "\"hi\""]) expect(out).not.toContain(leaked);
      expect(m.audits.length).toBe(1);
      expect(m.audits[0]).toMatchObject({ route: c.name, statusClass: "2xx", owner: "acme" });
    });
  }

  test("answers are closed field sets", async () => {
    const r = await call(mount([json(201, PULL)]), "POST", "/pulls", { ...R, title: "T", head: "h", base: "b" });
    expect(r.body).toEqual({ id: 11, number: 5, state: "open", html_url: "https://github.com/acme/api/pull/5", created_at: "2026-11-25T10:00:00Z" });
    const dispatch = await call(mount([new Response(null, { status: 204 })]), "POST", "/actions/dispatch", { ...R, workflow: "ci.yml", ref: "main" });
    expect(dispatch.body).toEqual({ dispatched: true });
  });

  test("a GitHub field in an unexpected form comes back as null, never as GitHub's value", async () => {
    const r = await call(mount([json(201, { id: "x", number: 5, state: "<script>", html_url: "https://evil.example/x", created_at: "yesterday" })]), "POST", "/issues", { ...R, title: "T" });
    expect(r.body).toEqual({ id: null, number: 5, state: null, html_url: null, created_at: null });
  });

  test("body fields outside the list are ignored: a title, owner or setting-like field cannot add to the GitHub body", async () => {
    const m = mount([json(201, PULL)]);
    await call(m, "POST", "/issues", { ...R, title: "T", assignees: ["x"], milestone: 1, state: "closed", workflow_dispatch_enabled: true, outbound_api_rate_limit_per_minute: -1, enabled_event_types: ["ping"], url: "https://evil.example" });
    expect(JSON.parse(m.sent[0]!.init.body!)).toEqual({ title: "T" });
  });
});

describe("request checks", () => {
  const bad = async (method: string, path: string, body: unknown, params: Record<string, string> = {}, query: Record<string, string> = {}) => {
    const m = mount([json(201, PULL)]);
    const r = await call(m, method, path, body, { params, query });
    return { r, m };
  };

  test("owner and repo must match the pattern; a path-like value is refused and nothing is sent", async () => {
    for (const owner of ["", "a/b", "..%2f", "a b", "x".repeat(101), 5, null]) {
      const { r, m } = await bad("POST", "/issues", { owner, repo: "api", title: "T" });
      expect([String(owner), r.status]).toEqual([String(owner), 400]);
      expect(m.sent.length).toBe(0);
    }
    for (const repo of ["a/b", "..?x=1", "x".repeat(101)]) expect((await bad("POST", "/issues", { owner: "acme", repo, title: "T" })).r.status).toBe(400);
  });

  test("numbers are positive whole numbers", async () => {
    for (const number of ["0", "-1", "1.5", "abc", "1e3", "01", "12345678901"]) {
      const { r, m } = await bad("POST", "/issues/:number/close", R, { number });
      expect([number, r.status]).toEqual([number, 400]);
      expect(m.sent.length).toBe(0);
    }
  });

  test("a title over 256, a body over 65536 and a missing title are refused", async () => {
    expect((await bad("POST", "/issues", { ...R, title: "x".repeat(257) })).r.status).toBe(400);
    expect((await bad("POST", "/issues", { ...R, title: "x".repeat(256) })).r.status).toBe(201);
    expect((await bad("POST", "/issues", { ...R, title: "T", body: "x".repeat(CAPS.body + 1) })).r.status).toBe(400);
    expect((await bad("POST", "/issues", { ...R })).r.status).toBe(400);
    expect((await bad("POST", "/issues", null)).r.status).toBe(400);
  });

  test("labels, merge method, close reason and release fields are bounded", async () => {
    expect((await bad("POST", "/issues", { ...R, title: "T", labels: Array(21).fill("a") })).r.status).toBe(400);
    expect((await bad("POST", "/issues", { ...R, title: "T", labels: ["x".repeat(51)] })).r.status).toBe(400);
    expect((await bad("POST", "/pulls/:number/merge", { ...R, merge_method: "force" }, { number: "5" })).r.status).toBe(400);
    expect((await bad("POST", "/issues/:number/close", { ...R, reason: "because" }, { number: "5" })).r.status).toBe(400);
    expect((await bad("POST", "/releases", { ...R, tag_name: "bad tag" })).r.status).toBe(400);
    expect((await bad("POST", "/pulls", { ...R, title: "T", head: "a b", base: "main" })).r.status).toBe(400);
  });

  test("path segments are encoded: a workflow name cannot add a path", async () => {
    const { r, m } = await bad("POST", "/actions/dispatch", { ...R, workflow: "../x", ref: "main" });
    expect(r.status).toBe(400);
    expect(m.sent.length).toBe(0);
    const ok = mount([new Response(null, { status: 204 })]);
    await call(ok, "POST", "/actions/dispatch", { ...R, workflow: "build.yml", ref: "release/1.0" });
    expect(ok.sent[0]?.url).toBe("https://api.github.com/repos/acme/api/actions/workflows/build.yml/dispatches");
  });
});

describe("POST /actions/dispatch: the flag and the input caps", () => {
  const BODY = { ...R, workflow: "ci.yml", ref: "main" };

  test("workflow_dispatch_enabled off refuses 403 K9O_FEATURE_DISABLED before any call, and counts nothing", async () => {
    const m = mount([new Response(null, { status: 204 })], { settings: { ...SETTINGS, workflowDispatchEnabled: false } });
    const r = await call(m, "POST", "/actions/dispatch", BODY);
    expect([r.status, errCode(r)]).toEqual([403, "K9O_FEATURE_DISABLED"]);
    expect(m.sent.length).toBe(0);
    expect(m.t.log.length).toBe(0);
    expect(m.audits.length).toBe(0);
  });

  test("settings that cannot be read refuse the dispatch the same way", async () => {
    const m = mount([new Response(null, { status: 204 })], { settings: undefined });
    const r = await call(m, "POST", "/actions/dispatch", BODY);
    expect([r.status, errCode(r)]).toEqual([403, "K9O_FEATURE_DISABLED"]);
    expect(m.sent.length).toBe(0);
  });

  test("a settings read that throws refuses too", async () => {
    const m = mount([new Response(null, { status: 204 })]);
    m.deps.settings = { read: async () => { throw new Error("boom"); } };
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerRoutes(bff, ROUTES, () => m.deps);
    const r = await bff.dispatch({ path: "/actions/dispatch", params: {}, method: "POST", query: {}, headers: {}, body: BODY, operator: ADMIN }, ctx);
    expect([r.status, errCode(r)]).toEqual([403, "K9O_FEATURE_DISABLED"]);
    expect(m.sent.length).toBe(0);
  });

  test("a request body can never turn the flag on or lift the ceiling", async () => {
    const m = mount([new Response(null, { status: 204 })], { settings: { ...SETTINGS, workflowDispatchEnabled: false } });
    for (const extra of [{ workflow_dispatch_enabled: true }, { workflowDispatchEnabled: true }, { settings: { workflow_dispatch_enabled: true } }, { inputs: { workflow_dispatch_enabled: "true" } }]) {
      const r = await call(m, "POST", "/actions/dispatch", { ...BODY, ...extra });
      expect([r.status, errCode(r)]).toEqual([403, "K9O_FEATURE_DISABLED"]);
    }
    expect(m.sent.length).toBe(0);
    const capped = mount([json(201, PULL)], { settings: { ...SETTINGS, outboundApiRateLimitPerMinute: 1 }, tables: Object.assign(fakeTables(), {}) });
    capped.t.store.set(BUCKET, 1);
    const r = await call(capped, "POST", "/issues", { ...R, title: "T", outbound_api_rate_limit_per_minute: -1 });
    expect([r.status, errCode(r)]).toEqual([429, "K9O_RATE_LIMITED"]);
    expect(capped.sent.length).toBe(0);
  });

  test("the flag on sends one call with the allowlisted body", async () => {
    const m = mount([new Response(null, { status: 204 })]);
    const r = await call(m, "POST", "/actions/dispatch", { ...BODY, inputs: { env: "prod" }, extra: 1 });
    expect(r.status).toBe(200);
    expect(m.sent.length).toBe(1);
    expect(JSON.parse(m.sent[0]!.init.body!)).toEqual({ ref: "main", inputs: { env: "prod" } });
  });

  test("inputs: at most 10 entries, string values only, each at most 1024 characters, safe names", async () => {
    const ten = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, "v"]));
    const eleven = { ...ten, k10: "v" };
    const cases: Array<[string, unknown, number]> = [
      ["ten entries", ten, 200],
      ["eleven entries", eleven, 400],
      ["1024 characters", { a: "x".repeat(1024) }, 200],
      ["1025 characters", { a: "x".repeat(1025) }, 400],
      ["a number value", { a: 1 }, 400],
      ["a boolean value", { a: true }, 400],
      ["a nested object", { a: { b: "c" } }, 400],
      ["a null value", { a: null }, 400],
      ["a bad name", { "a b": "x" }, 400],
      ["an array", ["x"], 400],
      ["a string", "x", 400],
    ];
    for (const [name, inputs, status] of cases) {
      const m = mount([new Response(null, { status: 204 })]);
      const r = await call(m, "POST", "/actions/dispatch", { ...BODY, inputs });
      expect([name, r.status]).toEqual([name, status]);
      expect([name, m.sent.length]).toEqual([name, status === 200 ? 1 : 0]);
    }
  });

  test("an own __proto__ input name is refused", async () => {
    const m = mount([new Response(null, { status: 204 })]);
    const r = await call(m, "POST", "/actions/dispatch", { ...BODY, inputs: JSON.parse('{"__proto__":"x"}') });
    expect(r.status).toBe(400);
    expect(m.sent.length).toBe(0);
  });
});

describe("GET /repos reads exactly one page", () => {
  const page = json(200, Array.from({ length: 3 }, (_, i) => ({ id: i + 1, full_name: `acme/r${i}`, private: false, html_url: `https://github.com/acme/r${i}` })), { link: '<https://api.github.com/x?page=2>; rel="next"' });

  test("one call even when GitHub says there is a next page; has_more says so", async () => {
    const m = mount([page]);
    const r = await call(m, "GET", "/repos", null, { query: { owner: "acme" } });
    expect(m.sent.length).toBe(1);
    expect(m.sent[0]?.url).toBe("https://api.github.com/orgs/acme/repos?type=all&per_page=30&page=1");
    expect(r.body).toMatchObject({ page: 1, per_page: 30, has_more: true });
    expect((r.body as { repositories: unknown[] }).repositories.length).toBe(3);
  });

  test("per_page over 100, a zero or a non-number is refused; owner is required", async () => {
    for (const q of [{ owner: "acme", per_page: "101" }, { owner: "acme", per_page: "0" }, { owner: "acme", per_page: "x" }, { owner: "acme", page: "0" }, {}, { owner: "a/b" }]) {
      const m = mount([page]);
      const r = await call(m, "GET", "/repos", null, { query: q as Record<string, string> });
      expect([JSON.stringify(q), r.status]).toEqual([JSON.stringify(q), 400]);
      expect(m.sent.length).toBe(0);
    }
    const m = mount([page]);
    await call(m, "GET", "/repos", null, { query: { owner: "acme", per_page: "100" } });
    expect(m.sent[0]?.url).toContain("per_page=100");
  });
});

describe("GitHub answers and unbound credentials", () => {
  const issue = { ...R, title: "T" };
  test("429 and 403 with x-ratelimit-remaining 0 are 503 GITHUB_API_RATE_LIMITED", async () => {
    for (const gh of [json(429, {}), json(403, {}, { "x-ratelimit-remaining": "0" })]) {
      const r = await call(mount([gh]), "POST", "/issues", issue);
      expect([r.status, errCode(r)]).toEqual([503, "GITHUB_API_RATE_LIMITED"]);
    }
  });
  test("a 403 without the header is not a rate limit: 502 with the status only", async () => {
    const r = await call(mount([json(403, { message: "SECRET detail" })]), "POST", "/issues", issue);
    expect([r.status, errCode(r)]).toEqual([502, "K9O_UPSTREAM_UNAVAILABLE"]);
    expect(JSON.stringify(r.body)).not.toContain("SECRET");
    expect((r.body as { error: { context: unknown } }).error.context).toEqual({ status: 403 });
  });
  test("404 and 410", async () => {
    const nf = await call(mount([json(404, {})]), "POST", "/issues", issue);
    expect([nf.status, errCode(nf)]).toEqual([404, "GITHUB_REPOSITORY_NOT_FOUND"]);
    const gone = await call(mount([json(410, {})]), "POST", "/issues", issue);
    expect([gone.status, errCode(gone)]).toEqual([410, "GITHUB_INSTALLATION_SUSPENDED"]);
  });
  test("any other failure is 502 with the status only, and nothing is retried", async () => {
    for (const status of [400, 422, 500, 502, 503]) {
      const m = mount([json(status, { message: "SECRET detail" })]);
      const r = await call(m, "POST", "/issues", issue);
      expect([status, r.status, errCode(r)]).toEqual([status, 502, "K9O_UPSTREAM_UNAVAILABLE"]);
      expect(JSON.stringify(r.body)).not.toContain("SECRET");
      expect(m.sent.length).toBe(1);
    }
    const thrown = mount([new Error("socket SECRET")]);
    const r = await call(thrown, "POST", "/issues", issue);
    expect([r.status, errCode(r)]).toEqual([502, "K9O_UPSTREAM_UNAVAILABLE"]);
    expect(JSON.stringify(r.body)).not.toContain("SECRET");
    expect(thrown.sent.length).toBe(1);
  });
  test("any other core refusal, including an undeclared role, is an upstream failure, not the unbound answer", async () => {
    for (const code of ["K9O_CREDENTIAL_ROLE_UNDECLARED", "K9O_STATE_CONFLICT"]) {
      const r = await call(mount([new KErr(code, { reason: "credential_not_bound" })], { settings: SETTINGS }), "POST", "/issues", issue);
      expect([code, r.status, errCode(r)]).toEqual([code, 502, "K9O_UPSTREAM_UNAVAILABLE"]);
    }
  });
  test("an owner, repo or workflow segment that is a dot, two dots or starts with a dot is refused before any call", async () => {
    for (const bad of [".", "..", ".hidden", "..x"]) {
      for (const f of ["owner", "repo"]) {
        const m = mount([json(201, PULL)], { settings: SETTINGS });
        const r = await call(m, "POST", "/issues", { owner: "acme", repo: "api", title: "T", [f]: bad });
        expect([f, bad, r.status, m.sent.length]).toEqual([f, bad, 400, 0]);
      }
      const m = mount([json(204, {})], { settings: { ...SETTINGS, workflowDispatchEnabled: true } });
      const r = await call(m, "POST", "/actions/dispatch", { owner: "acme", repo: "api", workflow: bad, ref: "main" });
      expect(["workflow", bad, r.status, m.sent.length]).toEqual(["workflow", bad, 400, 0]);
    }
  });
  test("a 2xx answer that is not JSON is 502", async () => {
    const r = await call(mount([new Response("not json", { status: 200 })]), "POST", "/issues", issue);
    expect(r.status).toBe(502);
  });

  test("an unbound role (core refuses the send) is core's K9O_CREDENTIAL_ROLE_UNBOUND, answered 409 K9O_STATE_CONFLICT credential_not_bound, one attempt, no retry", async () => {
    for (const c of CASES) {
      const m = mount([new KErr("K9O_CREDENTIAL_ROLE_UNBOUND", { role: "github-api" })], { settings: SETTINGS });
      const r = await call(m, c.method, c.path, c.body, { params: c.params ?? {}, query: c.query ?? {} });
      expect([c.name, r.status, errCode(r)]).toEqual([c.name, 409, "K9O_STATE_CONFLICT"]);
      expect((r.body as { error: { context: unknown } }).error.context).toEqual({ reason: "credential_not_bound" });
      expect(m.sent.length).toBe(1);
      expect(m.audits[0]?.statusClass).toBe("unsent");
    }
  });

  test("through credentialsFetch: the role is github-api, no credential header is added, and core's refusal reaches the route", async () => {
    const seen: Array<{ role: string; req: { method: string; url: string; headers?: Record<string, string> } }> = [];
    const send = credentialsFetch({
      send: async (role, req) => {
        seen.push({ role, req });
        throw new KErr("K9O_CREDENTIAL_ROLE_UNBOUND", { role: "github-api" });
      },
    });
    const m = mount();
    m.deps.fetch = send;
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerRoutes(bff, ROUTES, () => m.deps);
    const r = await bff.dispatch({ path: "/issues", params: {}, method: "POST", query: {}, headers: {}, body: issue, operator: ADMIN }, ctx);
    expect(r.status).toBe(409);
    expect(seen.length).toBe(1);
    expect(seen[0]?.role).toBe("github-api");
    expect(Object.keys(seen[0]!.req.headers ?? {}).map((k) => k.toLowerCase())).not.toContain("authorization");
  });
});

describe("settings are read per call and fail closed", () => {
  test("settings that cannot be read refuse every non-dispatch route 503 settings_unavailable, with no call and no count", async () => {
    for (const c of CASES.filter((x) => x.name !== "actions.dispatch")) {
      const m = mount([c.gh], { settings: undefined });
      const r = await call(m, c.method, c.path, c.body, { params: c.params ?? {}, query: c.query ?? {} });
      expect([c.name, r.status, errCode(r)]).toEqual([c.name, 503, "settings_unavailable"]);
      expect(m.sent.length).toBe(0);
      expect(m.t.log.length).toBe(0);
    }
  });

  test("parseSettings: a missing, mistyped or out-of-bounds value is unreadable, never a default", () => {
    const good = { workflow_dispatch_enabled: false, enabled_event_types: ["push"], outbound_api_rate_limit_per_minute: 60 };
    expect(parseSettings(good)).toEqual({ workflowDispatchEnabled: false, enabledEventTypes: ["push"], outboundApiRateLimitPerMinute: 60 });
    expect(parseSettings({ ...good, outbound_api_rate_limit_per_minute: -1 })?.outboundApiRateLimitPerMinute).toBe(-1);
    for (const patch of [
      { workflow_dispatch_enabled: "true" }, { workflow_dispatch_enabled: undefined }, { enabled_event_types: ["ping"] }, { enabled_event_types: "push" },
      { enabled_event_types: undefined }, { outbound_api_rate_limit_per_minute: 0 }, { outbound_api_rate_limit_per_minute: -2 }, { outbound_api_rate_limit_per_minute: 1.5 },
      { outbound_api_rate_limit_per_minute: "60" }, { outbound_api_rate_limit_per_minute: 100001 },
    ]) expect([JSON.stringify(patch), parseSettings({ ...good, ...patch })]).toEqual([JSON.stringify(patch), undefined]);
  });
});

describe("the per-minute counter", () => {
  const issue = { ...R, title: "T" };

  test("each call is counted in the install's table, and the ceiling refuses the next one with no GitHub call", async () => {
    const t = fakeTables();
    const m = mount([json(201, PULL)], { settings: { ...SETTINGS, outboundApiRateLimitPerMinute: 2 }, tables: t });
    expect((await call(m, "POST", "/issues", issue)).status).toBe(201);
    expect((await call(m, "POST", "/issues", issue)).status).toBe(201);
    expect(t.store.get(BUCKET)).toBe(2);
    const over = await call(m, "POST", "/issues", issue);
    expect([over.status, errCode(over)]).toEqual([429, "K9O_RATE_LIMITED"]);
    expect(m.sent.length).toBe(2);
    expect(t.store.get(BUCKET)).toBe(2);
  });

  test("a new minute starts a new count", async () => {
    const t = fakeTables();
    t.store.set(BUCKET - 1, 60);
    const m = mount([json(201, PULL)], { tables: t });
    expect((await call(m, "POST", "/issues", issue)).status).toBe(201);
    expect(t.store.get(BUCKET)).toBe(1);
    expect(t.store.has(BUCKET - 1)).toBe(false);
  });

  test("-1 means no ceiling and the counter is not touched", async () => {
    const t = fakeTables();
    const m = mount([json(201, PULL)], { settings: { ...SETTINGS, outboundApiRateLimitPerMinute: -1 }, tables: t });
    expect((await call(m, "POST", "/issues", issue)).status).toBe(201);
    expect(t.log).toEqual([]);
  });

  test("a counter that cannot be read refuses the call (fail closed): 503, no GitHub call", async () => {
    const m = mount([json(201, PULL)], { tables: fakeTables({ failQuery: true }) });
    const r = await call(m, "POST", "/issues", issue);
    expect([r.status, errCode(r)]).toEqual([503, "rate_counter_unavailable"]);
    expect(m.sent.length).toBe(0);
  });

  test("a counter that cannot be written refuses the call (fail closed): 503, no GitHub call", async () => {
    const m = mount([json(201, PULL)], { tables: fakeTables({ failUpsert: true }) });
    const r = await call(m, "POST", "/issues", issue);
    expect([r.status, errCode(r)]).toEqual([503, "rate_counter_unavailable"]);
    expect(m.sent.length).toBe(0);
  });

  test("a garbled stored count refuses the call", async () => {
    const t = fakeTables();
    (t.tables as { query: unknown }).query = async () => ({ rows: [{ minute_bucket: BUCKET, count: "lots" }] });
    const m = mount([json(201, PULL)], { tables: t });
    expect((await call(m, "POST", "/issues", issue)).status).toBe(503);
    expect(m.sent.length).toBe(0);
  });

  test("a refused request (400) does not use up the budget", async () => {
    const t = fakeTables();
    const m = mount([json(201, PULL)], { tables: t });
    await call(m, "POST", "/issues", { ...R });
    expect(t.log).toEqual([]);
  });
});

describe("the outbound audit event", () => {
  test("it carries the route, status class and owner and repo names, never content", async () => {
    const m = mount([json(201, PULL)]);
    await call(m, "POST", "/issues", { ...R, title: "TITLE-TEXT", body: "BODY-TEXT", labels: ["LABEL-TEXT"] });
    expect(m.audits).toEqual([{ route: "issues.create", statusClass: "2xx", owner: "acme", repo: "api" }]);
    expect(JSON.stringify(m.audits)).not.toMatch(/TITLE-TEXT|BODY-TEXT|LABEL-TEXT/);
    expect(Object.keys(outboundCallPayload({ route: "x", statusClass: "2xx", owner: "o", repo: "r", ...{ title: "T" } } as AuditEvent)).sort()).toEqual(["owner", "repo", "route", "status_class"]);
  });

  test("the status class follows GitHub's answer", async () => {
    const m = mount([json(404, {})]);
    await call(m, "POST", "/issues", { ...R, title: "T" });
    expect(m.audits[0]?.statusClass).toBe("4xx");
  });

  test("an audit emit that rejects or throws never fails the call", async () => {
    for (const audit of [async () => { throw new Error("no route"); }, () => { throw new Error("sync"); }]) {
      const m = mount([json(201, PULL)], { audit: audit as never });
      const r = await call(m, "POST", "/issues", { ...R, title: "T" });
      expect(r.status).toBe(201);
    }
  });
});
