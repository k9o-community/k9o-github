/**
 * k9o-github: the one GitHub call behind each outbound route, and the checks every request passes first.
 *
 * The request goes out through the injected egress fetch (`credentials.send` on the `github-api` role); core adds the
 * credential. Nothing here holds a secret or sets a credential header. The url strings are built against
 * https://api.github.com only as the request url; the binding decides where the call really goes.
 *
 * One call per route, no retry. A GitHub answer is read into a closed set of fields by the route; no GitHub body is
 * passed on. Errors:
 *   - 429, or 403 with `x-ratelimit-remaining: 0`   -> 503 GITHUB_API_RATE_LIMITED
 *   - 404                                           -> 404 GITHUB_REPOSITORY_NOT_FOUND
 *   - 410                                           -> 410 GITHUB_INSTALLATION_SUSPENDED
 *   - any other failure                             -> 502 K9O_UPSTREAM_UNAVAILABLE, with the status only
 *   - the role is not bound (core refuses the send) -> 409 K9O_STATE_CONFLICT, reason credential_not_bound
 */
import type { EgressFetch } from "./credentials.ts";
import { GithubErrorCode, GithubErrorHttpStatus } from "./errors.ts";

export const GITHUB_API = "https://api.github.com";

export const OWNER_REPO_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;
const POSITIVE_INT_RE = /^[1-9][0-9]{0,9}$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,255}$/;
const HEAD_RE = /^[A-Za-z0-9._/:-]{1,255}$/;
const WORKFLOW_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,254}$/;
const INPUT_KEY_RE = /^[A-Za-z0-9_-]{1,100}$/;

/** GitHub's own caps. */
export const CAPS = {
  title: 256,
  body: 65536,
  releaseBody: 125000,
  labels: 20,
  label: 50,
  inputs: 10,
  inputValue: 1024,
  perPage: 100,
} as const;

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export type Fail = { ok: false; code: string; message: string };
export type Parsed<T> = { ok: true; value: T } | Fail;
const bad = (message: string): Fail => ({ ok: false, code: "INVALID_REQUEST_BODY", message });

export function ownerRepo(b: Record<string, unknown>): Parsed<{ owner: string; repo: string }> {
  const { owner, repo } = b;
  if (typeof owner !== "string" || !OWNER_REPO_RE.test(owner)) return bad("owner must be 1 to 100 characters of letters, digits, dot, underscore or hyphen, and not start with a dot");
  if (typeof repo !== "string" || !OWNER_REPO_RE.test(repo)) return bad("repo must be 1 to 100 characters of letters, digits, dot, underscore or hyphen, and not start with a dot");
  return { ok: true, value: { owner, repo } };
}

export function positiveInt(raw: unknown, what: string): Parsed<number> {
  if (typeof raw !== "string" || !POSITIVE_INT_RE.test(raw)) return bad(`${what} must be a positive whole number`);
  return { ok: true, value: Number(raw) };
}

/** A required text field: a string of 1 to `max` characters. */
export function text(b: Record<string, unknown>, key: string, max: number): Parsed<string> {
  const v = b[key];
  if (typeof v !== "string" || v.trim() === "" || [...v].length > max) return bad(`${key} must be a non-empty string of at most ${max} characters`);
  return { ok: true, value: v };
}

/** An optional text field: absent is fine, present must be a string of at most `max` characters. */
export function optText(b: Record<string, unknown>, key: string, max: number): Parsed<string | undefined> {
  const v = b[key];
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== "string" || [...v].length > max) return bad(`${key} must be a string of at most ${max} characters`);
  return { ok: true, value: v };
}

export function optBool(b: Record<string, unknown>, key: string): Parsed<boolean | undefined> {
  const v = b[key];
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== "boolean") return bad(`${key} must be true or false`);
  return { ok: true, value: v };
}

export function pattern(b: Record<string, unknown>, key: string, re: RegExp, what: string): Parsed<string> {
  const v = b[key];
  if (typeof v !== "string" || !re.test(v)) return bad(`${key} must be ${what}`);
  return { ok: true, value: v };
}

export const BRANCH = { head: HEAD_RE, base: REF_RE, ref: REF_RE, workflow: WORKFLOW_RE } as const;

/** `inputs` for a workflow dispatch: at most 10 entries, string values only, each at most 1024 characters. */
export function dispatchInputs(raw: unknown): Parsed<Record<string, string> | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isObj(raw)) return bad("inputs must be an object of string values");
  const keys = Object.keys(raw);
  if (keys.length > CAPS.inputs) return bad(`inputs holds at most ${CAPS.inputs} entries`);
  const entries: Array<[string, string]> = [];
  for (const k of keys) {
    const v = raw[k];
    if (k === "__proto__" || !INPUT_KEY_RE.test(k)) return bad("an inputs name must be 1 to 100 characters of letters, digits, underscore or hyphen");
    if (typeof v !== "string" || [...v].length > CAPS.inputValue) return bad(`each inputs value must be a string of at most ${CAPS.inputValue} characters`);
    entries.push([k, v]);
  }
  return { ok: true, value: Object.fromEntries(entries) };
}

export function enc(segment: string): string {
  return encodeURIComponent(segment);
}

export type RouteError = { status: number; code: string; message: string; context?: Record<string, unknown> };

/** What a call came to: the parsed 2xx answer, or the error to give back. `statusClass` is for the audit event. */
export type CallResult =
  | { ok: true; status: number; json: Record<string, unknown>; headers: Headers; statusClass: string }
  | { ok: false; error: RouteError; statusClass: string };

const classOf = (status: number): string => `${Math.floor(status / 100)}xx`;

/** Whether a thrown send error is core saying the role has no credential bound to this install. */
export function isNotBound(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  return code === "K9O_CREDENTIAL_ROLE_UNBOUND";
}

export async function callGitHub(
  fetch: EgressFetch,
  method: "GET" | "POST" | "PUT" | "PATCH",
  path: string,
  body?: Record<string, unknown>,
): Promise<CallResult> {
  let res: Response;
  try {
    res = await fetch(`${GITHUB_API}${path}`, {
      method,
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    if (isNotBound(e)) {
      return { ok: false, statusClass: "unsent", error: { status: 409, code: "K9O_STATE_CONFLICT", message: "No GitHub credential is bound to this install. Nothing was sent.", context: { reason: "credential_not_bound" } } };
    }
    // Never echo what was thrown: it could hold a body.
    return { ok: false, statusClass: "unsent", error: { status: 502, code: "K9O_UPSTREAM_UNAVAILABLE", message: "GitHub could not be reached." } };
  }

  const status = res.status;
  if (status === 429 || (status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) {
    const code = GithubErrorCode.API_RATE_LIMITED;
    return { ok: false, statusClass: classOf(status), error: { status: GithubErrorHttpStatus[code], code, message: "GitHub's rate limit was reached." } };
  }
  if (status === 404) {
    const code = GithubErrorCode.REPOSITORY_NOT_FOUND;
    return { ok: false, statusClass: classOf(status), error: { status: GithubErrorHttpStatus[code], code, message: "The repository or item was not found, or the credential cannot see it." } };
  }
  if (status === 410) {
    const code = GithubErrorCode.INSTALLATION_SUSPENDED;
    return { ok: false, statusClass: classOf(status), error: { status: GithubErrorHttpStatus[code], code, message: "The GitHub installation is suspended." } };
  }
  if (status < 200 || status > 299) {
    return { ok: false, statusClass: classOf(status), error: { status: 502, code: "K9O_UPSTREAM_UNAVAILABLE", message: "GitHub answered with an error.", context: { status } } };
  }
  if (status === 204) return { ok: true, status, json: {}, headers: res.headers, statusClass: "2xx" };
  try {
    const parsed: unknown = await res.json();
    if (isObj(parsed) || Array.isArray(parsed)) {
      return { ok: true, status, json: (Array.isArray(parsed) ? { items: parsed } : parsed) as Record<string, unknown>, headers: res.headers, statusClass: "2xx" };
    }
  } catch {
    // fall through
  }
  return { ok: false, statusClass: "2xx", error: { status: 502, code: "K9O_UPSTREAM_UNAVAILABLE", message: "GitHub's answer could not be read.", context: { status } } };
}

// ---- the allowlists: what each answer carries back -------------------------------------------------------------------------

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
/** A state word GitHub uses: lowercase letters and underscore only. */
const word = (v: unknown): string | null => (typeof v === "string" && /^[a-z_]{1,32}$/.test(v) ? v : null);
/** A GitHub page address: https on github.com only. */
const pageUrl = (v: unknown): string | null => (typeof v === "string" && /^https:\/\/github\.com\/[^\s]{1,500}$/.test(v) ? v : null);
const time = (v: unknown): string | null => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T[0-9:.]{8,12}(Z|[+-]\d{2}:\d{2})$/.test(v) ? v : null);
const sha = (v: unknown): string | null => (typeof v === "string" && /^[0-9a-f]{40,64}$/.test(v) ? v : null);

export const allow = {
  pull: (j: Record<string, unknown>) => ({ id: num(j["id"]), number: num(j["number"]), state: word(j["state"]), html_url: pageUrl(j["html_url"]), created_at: time(j["created_at"]) }),
  merge: (j: Record<string, unknown>) => ({ merged: bool(j["merged"]), sha: sha(j["sha"]) }),
  issue: (j: Record<string, unknown>) => ({ id: num(j["id"]), number: num(j["number"]), state: word(j["state"]), html_url: pageUrl(j["html_url"]), created_at: time(j["created_at"]) }),
  closedIssue: (j: Record<string, unknown>) => ({ id: num(j["id"]), number: num(j["number"]), state: word(j["state"]), html_url: pageUrl(j["html_url"]), closed_at: time(j["closed_at"]) }),
  comment: (j: Record<string, unknown>) => ({ id: num(j["id"]), html_url: pageUrl(j["html_url"]), created_at: time(j["created_at"]) }),
  release: (j: Record<string, unknown>) => ({ id: num(j["id"]), draft: bool(j["draft"]), prerelease: bool(j["prerelease"]), html_url: pageUrl(j["html_url"]), created_at: time(j["created_at"]), published_at: time(j["published_at"]) }),
  repo: (j: Record<string, unknown>) => ({
    id: num(j["id"]),
    full_name: typeof j["full_name"] === "string" && /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/.test(j["full_name"]) ? j["full_name"] : null,
    private: bool(j["private"]),
    html_url: pageUrl(j["html_url"]),
  }),
};
