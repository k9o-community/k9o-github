/**
 * k9o-github: the outbound routes. Each makes one GitHub call through the platform's egress (`credentials.send` on the
 * `github-api` role) and answers a closed set of fields. All are `operator-jwt` and `PROJECT_ADMIN`; the manifest declares
 * them and test/routes.test.ts pins the declared list, openapi.yaml and this table to one another.
 *
 *   POST /pulls                      POST /pulls/:number/merge
 *   POST /issues                     POST /issues/:number/comments      POST /issues/:number/close
 *   POST /releases                   POST /actions/dispatch             GET /repos
 *
 * What a request can and cannot do:
 *   - the repository comes from `owner` and `repo` in the body (the query, for GET /repos), checked against
 *     ^[A-Za-z0-9._-]{1,100}$; the path is built here from encoded segments, never taken whole from the request;
 *   - the GitHub body is built only from the fields each route lists, within GitHub's own caps; every other body field is
 *     ignored, including a field named like an install setting: a setting comes only from the install's own settings;
 *   - a setting that cannot be read refuses the call; `workflow_dispatch_enabled` off refuses the dispatch before any call;
 *     the per-minute ceiling is counted in `github_rate_counters`, and a counter that cannot be read or written refuses
 *     the call. No call is made on any refusal.
 *
 * The audit event after each call carries the route name, status class and owner and repo names, never content, and its
 * failure never changes the answer.
 */
import type { BffNamespace, BffRequest, BffResponse, DispatchContext } from "@k9o/extension-runtime";
import type { EgressFetch } from "./credentials.ts";
import {
  BRANCH, CAPS, allow, callGitHub, dispatchInputs, enc, isObj, optBool, optText, ownerRepo, pattern, positiveInt, text,
  type Parsed, type RouteError,
} from "./outbound.ts";
import type { SettingsReader } from "./settings.ts";

export type RateTables = {
  query(table: string, filter?: Record<string, unknown>, opts?: { limit?: number }): Promise<{ rows: Array<Record<string, unknown>> }>;
  upsert(table: string, row: Record<string, unknown>, opts?: { conflictTarget?: string[] }): Promise<{ rowCount: number }>;
  delete?(table: string, filter: Record<string, unknown>): Promise<unknown>;
};

export type AuditEvent = { route: string; statusClass: string; owner: string; repo?: string };

export type RouteDeps = {
  fetch: EgressFetch;
  tables: RateTables;
  settings: SettingsReader;
  nowMs?: () => number;
  /** Best effort: a rejection is swallowed. */
  audit?: (event: AuditEvent) => Promise<void>;
};
export type DepsFor = (ctx: DispatchContext) => RouteDeps | Promise<RouteDeps>;

export type Route = {
  method: "GET" | "POST";
  /** The declared path template, exactly as in the manifest. */
  path: string;
  run: (req: BffRequest, deps: RouteDeps) => Promise<BffResponse>;
};

/** The verified roles that may use these routes. The manifest says PROJECT_ADMIN and the host enforces it; the handler checks again and fails closed. */
export const ADMIN_ROLES: ReadonlySet<string> = new Set(["PROJECT_ADMIN", "ORG_ADMIN", "ORG_OWNER"]);
/** An operator's POST to the BFF carries at most 1 MiB. */
export const OPERATOR_BFF_MAX_BYTES = 1024 * 1024;

export const RATE_TABLE = "github_rate_counters";

function failure(e: RouteError): BffResponse {
  return { status: e.status, body: { error: { code: e.code, message: e.message, ...(e.context !== undefined ? { context: e.context } : {}) } } };
}
const refuse = (status: number, code: string, message: string, context?: Record<string, unknown>): BffResponse => failure({ status, code, message, ...(context !== undefined ? { context } : {}) });

type Call = { method: "GET" | "POST" | "PUT" | "PATCH"; path: string; body?: Record<string, unknown> };
type Plan = { owner: string; repo?: string; call: Call; answer: (json: Record<string, unknown>, headers: Headers) => unknown; okStatus: number };
type Spec = { name: string; dispatch?: boolean; plan: (req: BffRequest) => Parsed<Plan> };

/** Drops the keys whose value is `undefined`, so an optional field that was not sent is not sent to GitHub. */
function defined(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/** Runs the first failed parse out of a list; the values of a list of successes. */
function all(...ps: Array<Parsed<unknown>>): { ok: true } | Extract<Parsed<never>, { ok: false }> {
  for (const p of ps) if (!p.ok) return p;
  return { ok: true };
}

/** One more call in this minute, or the refusal. A counter that cannot be read or written refuses (fail closed). */
async function countCall(deps: RouteDeps, limit: number): Promise<BffResponse | undefined> {
  if (limit === -1) return undefined;
  const bucket = Math.floor((deps.nowMs ?? Date.now)() / 60_000);
  try {
    const { rows } = await deps.tables.query(RATE_TABLE, { minute_bucket: bucket }, { limit: 1 });
    const row = rows.find((r) => Number(r["minute_bucket"]) === bucket);
    const used = row === undefined ? 0 : Number(row["count"]);
    if (!Number.isInteger(used) || used < 0) return refuse(503, "rate_counter_unavailable", "The call counter could not be read. Nothing was sent.");
    if (used >= limit) return refuse(429, "K9O_RATE_LIMITED", "This install's per-minute limit for GitHub calls is reached. Nothing was sent.");
    await deps.tables.upsert(RATE_TABLE, { minute_bucket: bucket, count: used + 1 }, { conflictTarget: ["minute_bucket"] });
  } catch {
    return refuse(503, "rate_counter_unavailable", "The call counter could not be read or written. Nothing was sent.");
  }
  // Housekeeping only: the minute before this one is no longer needed. A failure here changes nothing.
  try {
    await deps.tables.delete?.(RATE_TABLE, { minute_bucket: bucket - 1 });
  } catch {
    // ignored
  }
  return undefined;
}

async function runOutbound(spec: Spec, req: BffRequest, deps: RouteDeps): Promise<BffResponse> {
  const settings = await deps.settings.read().catch(() => undefined);
  if (spec.dispatch === true) {
    if (settings === undefined || !settings.workflowDispatchEnabled) {
      return refuse(403, "K9O_FEATURE_DISABLED", "Workflow dispatch is turned off for this install. Nothing was sent.", { setting: "workflow_dispatch_enabled" });
    }
  }
  if (settings === undefined) return refuse(503, "settings_unavailable", "The install settings could not be read. Nothing was sent.");

  const planned = spec.plan(req);
  if (!planned.ok) return refuse(400, planned.code, planned.message);
  const plan = planned.value;

  const limited = await countCall(deps, settings.outboundApiRateLimitPerMinute);
  if (limited !== undefined) return limited;

  const result = await callGitHub(deps.fetch, plan.call.method, plan.call.path, plan.call.body);
  try {
    await deps.audit?.({ route: spec.name, statusClass: result.statusClass, owner: plan.owner, ...(plan.repo !== undefined ? { repo: plan.repo } : {}) });
  } catch {
    // Best effort: the audit's failure never fails the call.
  }
  if (!result.ok) return failure(result.error);
  return { status: plan.okStatus, body: plan.answer(result.json, result.headers) };
}

const BAD_BODY = (): Parsed<never> => ({ ok: false, code: "INVALID_REQUEST_BODY", message: "a JSON object body is required" });

/** The `owner`, `repo` and body of a request, and a plan builder over them. */
function withBody(req: BffRequest, build: (b: Record<string, unknown>, o: string, r: string) => Parsed<Plan>): Parsed<Plan> {
  const b = req.body;
  if (!isObj(b)) return BAD_BODY();
  const or = ownerRepo(b);
  if (!or.ok) return or;
  return build(b, or.value.owner, or.value.repo);
}

const base = (o: string, r: string): string => `/repos/${enc(o)}/${enc(r)}`;

const SPECS: ReadonlyArray<{ method: "GET" | "POST"; path: string; spec: Spec }> = [
  {
    method: "POST",
    path: "/pulls",
    spec: {
      name: "pulls.create",
      plan: (req) =>
        withBody(req, (b, owner, repo) => {
          const title = text(b, "title", CAPS.title);
          const head = pattern(b, "head", BRANCH.head, "a branch name of 1 to 255 characters");
          const baseRef = pattern(b, "base", BRANCH.base, "a branch name of 1 to 255 characters");
          const body = optText(b, "body", CAPS.body);
          const draft = optBool(b, "draft");
          const bad = all(title, head, baseRef, body, draft);
          if (!bad.ok) return bad;
          return {
            ok: true,
            value: {
              owner, repo, okStatus: 201, answer: (j) => allow.pull(j),
              call: { method: "POST", path: `${base(owner, repo)}/pulls`, body: defined({ title: (title as { value: string }).value, head: (head as { value: string }).value, base: (baseRef as { value: string }).value, body: (body as { value?: string }).value, draft: (draft as { value?: boolean }).value }) },
            },
          };
        }),
    },
  },
  {
    method: "POST",
    path: "/pulls/:number/merge",
    spec: {
      name: "pulls.merge",
      plan: (req) => {
        const n = positiveInt(req.params["number"], "the pull request number");
        if (!n.ok) return n;
        return withBody(req, (b, owner, repo) => {
          const method = b["merge_method"];
          if (method !== undefined && method !== "merge" && method !== "squash" && method !== "rebase") return { ok: false, code: "INVALID_REQUEST_BODY", message: "merge_method must be merge, squash or rebase" };
          const title = optText(b, "commit_title", CAPS.title);
          const msg = optText(b, "commit_message", CAPS.body);
          const bad = all(title, msg);
          if (!bad.ok) return bad;
          return {
            ok: true,
            value: {
              owner, repo, okStatus: 200, answer: (j) => allow.merge(j),
              call: { method: "PUT", path: `${base(owner, repo)}/pulls/${n.value}/merge`, body: defined({ merge_method: method, commit_title: (title as { value?: string }).value, commit_message: (msg as { value?: string }).value }) },
            },
          };
        });
      },
    },
  },
  {
    method: "POST",
    path: "/issues",
    spec: {
      name: "issues.create",
      plan: (req) =>
        withBody(req, (b, owner, repo) => {
          const title = text(b, "title", CAPS.title);
          const body = optText(b, "body", CAPS.body);
          const bad = all(title, body);
          if (!bad.ok) return bad;
          const labels = b["labels"];
          if (labels !== undefined && (!Array.isArray(labels) || labels.length > CAPS.labels || !labels.every((l) => typeof l === "string" && l.trim() !== "" && [...l].length <= CAPS.label))) {
            return { ok: false, code: "INVALID_REQUEST_BODY", message: `labels must be at most ${CAPS.labels} strings of 1 to ${CAPS.label} characters` };
          }
          return {
            ok: true,
            value: {
              owner, repo, okStatus: 201, answer: (j) => allow.issue(j),
              call: { method: "POST", path: `${base(owner, repo)}/issues`, body: defined({ title: (title as { value: string }).value, body: (body as { value?: string }).value, labels: labels === undefined ? undefined : [...(labels as string[])] }) },
            },
          };
        }),
    },
  },
  {
    method: "POST",
    path: "/issues/:number/comments",
    spec: {
      name: "issues.comment",
      plan: (req) => {
        const n = positiveInt(req.params["number"], "the issue number");
        if (!n.ok) return n;
        return withBody(req, (b, owner, repo) => {
          const body = text(b, "body", CAPS.body);
          if (!body.ok) return body;
          return { ok: true, value: { owner, repo, okStatus: 201, answer: (j) => allow.comment(j), call: { method: "POST", path: `${base(owner, repo)}/issues/${n.value}/comments`, body: { body: body.value } } } };
        });
      },
    },
  },
  {
    method: "POST",
    path: "/issues/:number/close",
    spec: {
      name: "issues.close",
      plan: (req) => {
        const n = positiveInt(req.params["number"], "the issue number");
        if (!n.ok) return n;
        return withBody(req, (b, owner, repo) => {
          const reason = b["reason"];
          if (reason !== undefined && reason !== "completed" && reason !== "not_planned") return { ok: false, code: "INVALID_REQUEST_BODY", message: "reason must be completed or not_planned" };
          return { ok: true, value: { owner, repo, okStatus: 200, answer: (j) => allow.closedIssue(j), call: { method: "PATCH", path: `${base(owner, repo)}/issues/${n.value}`, body: defined({ state: "closed", state_reason: reason }) } } };
        });
      },
    },
  },
  {
    method: "POST",
    path: "/releases",
    spec: {
      name: "releases.create",
      plan: (req) =>
        withBody(req, (b, owner, repo) => {
          const tag = pattern(b, "tag_name", BRANCH.ref, "a tag name of 1 to 255 characters");
          const name = optText(b, "name", CAPS.title);
          const body = optText(b, "body", CAPS.releaseBody);
          const target = b["target_commitish"] === undefined ? ({ ok: true, value: undefined } as Parsed<string | undefined>) : pattern(b, "target_commitish", BRANCH.ref, "a branch or commit of 1 to 255 characters");
          const draft = optBool(b, "draft");
          const pre = optBool(b, "prerelease");
          const bad = all(tag, name, body, target, draft, pre);
          if (!bad.ok) return bad;
          return {
            ok: true,
            value: {
              owner, repo, okStatus: 201, answer: (j) => allow.release(j),
              call: {
                method: "POST", path: `${base(owner, repo)}/releases`,
                body: defined({ tag_name: (tag as { value: string }).value, name: (name as { value?: string }).value, body: (body as { value?: string }).value, target_commitish: (target as { value?: string }).value, draft: (draft as { value?: boolean }).value, prerelease: (pre as { value?: boolean }).value }),
              },
            },
          };
        }),
    },
  },
  {
    method: "POST",
    path: "/actions/dispatch",
    spec: {
      name: "actions.dispatch",
      dispatch: true,
      plan: (req) =>
        withBody(req, (b, owner, repo) => {
          const workflow = pattern(b, "workflow", BRANCH.workflow, "a workflow file name or id of 1 to 255 characters");
          const ref = pattern(b, "ref", BRANCH.ref, "a branch or tag name of 1 to 255 characters");
          const inputs = dispatchInputs(b["inputs"]);
          const bad = all(workflow, ref, inputs);
          if (!bad.ok) return bad;
          return {
            ok: true,
            value: {
              owner, repo, okStatus: 200, answer: () => ({ dispatched: true }),
              call: { method: "POST", path: `${base(owner, repo)}/actions/workflows/${enc((workflow as { value: string }).value)}/dispatches`, body: defined({ ref: (ref as { value: string }).value, inputs: (inputs as { value?: Record<string, string> }).value }) },
            },
          };
        }),
    },
  },
  {
    method: "GET",
    path: "/repos",
    spec: {
      name: "repos.list",
      plan: (req) => {
        const one = (k: string): string | undefined => {
          const v = Array.isArray(req.query[k]) ? req.query[k]?.[0] : req.query[k];
          return typeof v === "string" ? v : undefined;
        };
        const owner = pattern({ owner: one("owner") }, "owner", /^[A-Za-z0-9._-]{1,100}$/, "1 to 100 characters of letters, digits, dot, underscore or hyphen");
        if (!owner.ok) return owner;
        const whole = (k: string, def: number, max: number): Parsed<number> => {
          const v = one(k);
          if (v === undefined) return { ok: true, value: def };
          if (!/^[1-9][0-9]{0,5}$/.test(v) || Number(v) > max) return { ok: false, code: "INVALID_REQUEST", message: `${k} must be a whole number from 1 to ${max}` };
          return { ok: true, value: Number(v) };
        };
        const perPage = whole("per_page", 30, CAPS.perPage);
        if (!perPage.ok) return perPage;
        const page = whole("page", 1, 100_000);
        if (!page.ok) return page;
        return {
          ok: true,
          value: {
            owner: owner.value, okStatus: 200,
            // One page, exactly: the answer says whether GitHub has a next one and the caller asks for it.
            answer: (j, h) => ({
              repositories: ((j["items"] as unknown[] | undefined) ?? []).filter(isObj).slice(0, CAPS.perPage).map((r) => allow.repo(r)),
              page: page.value,
              per_page: perPage.value,
              has_more: /rel="next"/.test(h.get("link") ?? ""),
            }),
            call: { method: "GET", path: `/orgs/${enc(owner.value)}/repos?type=all&per_page=${perPage.value}&page=${page.value}` },
          },
        };
      },
    },
  },
];

export const ROUTES: readonly Route[] = SPECS.map(({ method, path, spec }) => ({ method, path, run: (req, deps) => runOutbound(spec, req, deps) }));

/**
 * One handler per path (`k9o.bff` keys by path only) that switches on the method. Every route first needs a verified operator
 * with an admin role: the host enforces the manifest's `min_role`, and this checks the verified roles again and fails closed.
 */
export function registerRoutes(bff: BffNamespace, routes: readonly Route[], depsFor: DepsFor): void {
  const byPath = new Map<string, Map<string, Route>>();
  for (const r of routes) {
    const m = byPath.get(r.path) ?? new Map<string, Route>();
    m.set(r.method, r);
    byPath.set(r.path, m);
  }
  for (const [path, methods] of byPath) {
    bff.handle(path, async (req, ctx): Promise<BffResponse> => {
      const route = methods.get(req.method.toUpperCase());
      if (route === undefined) return refuse(405, "METHOD_NOT_ALLOWED", `${req.method} is not served on ${path}`);
      if (req.operator === undefined) return refuse(401, "OPERATOR_REQUIRED", "this route needs a signed-in operator");
      if (!req.operator.roles.some((r) => ADMIN_ROLES.has(r))) return refuse(403, "FORBIDDEN", "this route needs the project role PROJECT_ADMIN");
      if (route.method === "POST" && req.body !== null && req.body !== undefined && Buffer.byteLength(JSON.stringify(req.body), "utf8") > OPERATOR_BFF_MAX_BYTES) {
        return refuse(413, "REQUEST_TOO_LARGE", "the request body is over the 1 MiB limit for a request to this route");
      }
      try {
        return await route.run(req, await depsFor(ctx));
      } catch {
        // Never echo what was thrown: it could hold a body.
        return refuse(500, "INTERNAL_ERROR", "the request could not be completed");
      }
    });
  }
}
