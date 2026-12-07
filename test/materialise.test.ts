import { describe, expect, test } from "bun:test";
import { createExtensionClient as _createExtensionClient } from "@k9o/extension-runtime";
import { materialiseEvent } from "../src/materialise.ts";
import type { NormalisedEvent } from "../src/webhook.ts";

// The egress proxy marks every pass-through of an UPSTREAM response (`x-k9o-egress: proxied`); the SDK
// throws an unmarked non-2xx as a proxy-originated KError instead. These mocks stand in for the proxy
// AND the upstream, so mark each response the way the real proxy would.
const createExtensionClient: typeof _createExtensionClient = (opts) => {
  const fetchFn = opts?.fetchFn;
  if (fetchFn === undefined) return _createExtensionClient(opts);
  const marked = (async (...a: Parameters<typeof fetch>) => {
    const res = await fetchFn(...a);
    if (res.headers.has("x-k9o-egress")) return res;
    const headers = new Headers(res.headers);
    headers.set("x-k9o-egress", "proxied");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }) as typeof fetch;
  return _createExtensionClient({ ...opts, fetchFn: marked });
};

const TEST_CTX = {
  pluginToken: "tok_test_mat",
  baseUrl: "https://api.k9o.test/v2",
  projectId: "proj_test_mat",
  projectSlug: "test-github",
  extensionSlug: "github",
} as const;

type RecordedCall = { url: string; body: unknown };

function makeMock(): { fetchFn: typeof globalThis.fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    let body: unknown;
    if (init?.body) {
      try { body = JSON.parse(String(init.body)); } catch { body = String(init.body); }
    }
    calls.push({ url, body });
    return new Response(
      JSON.stringify({ data: { rowCount: 1, rows: [] }, meta: { cursor: null, subscription: null, idempotency: null, warnings: null } }),
      { status: 200 },
    );
  };
  return { fetchFn: fetchFn as typeof globalThis.fetch, calls };
}

function makePrEvent(): NormalisedEvent {
  return {
    eventType: "pull_request",
    action: "opened",
    deliveryId: "delivery-pr-001",
    eventId: "sha256:delivery-pr-001",
    repositoryFullName: "acme/api",
    repositoryId: 12345,
    senderLogin: "alice",
    payload: {
      repository: {
        id: 12345,
        full_name: "acme/api",
        owner: { login: "acme", type: "Organization" },
        private: false,
        default_branch: "main",
        description: "API service",
        html_url: "https://github.com/acme/api",
        pushed_at: "2026-05-20T10:00:00Z",
      },
      pull_request: {
        number: 42,
        id: 999000,
        state: "open",
        merged: false,
        title: "Add feature",
        user: { login: "alice" },
        head: { ref: "feat/add-feature" },
        base: { ref: "main" },
        html_url: "https://github.com/acme/api/pull/42",
        created_at: "2026-05-20T10:00:00Z",
        updated_at: "2026-05-20T10:00:00Z",
      },
      sender: { login: "alice" },
    },
    receivedAtMs: 1716200000000,
  };
}

describe("materialiseEvent — pull_request", () => {
  test("upserts event ledger, repository, pull_request, and advances sync state", async () => {
    const { fetchFn, calls } = makeMock();
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });

    await materialiseEvent(makePrEvent(), k9o);

    const upsertUrls = calls.filter((c) => c.url.includes("/tables/")).map((c) => c.url);

    // Should have upserted: github_events, github_repositories, github_pull_requests, github_sync_state
    expect(upsertUrls.some((u) => u.includes("github_events"))).toBe(true);
    expect(upsertUrls.some((u) => u.includes("github_repositories"))).toBe(true);
    expect(upsertUrls.some((u) => u.includes("github_pull_requests"))).toBe(true);
    expect(upsertUrls.some((u) => u.includes("github_sync_state"))).toBe(true);
    // issues + releases not touched for pull_request event
    expect(upsertUrls.some((u) => u.includes("github_issues"))).toBe(false);
    expect(upsertUrls.some((u) => u.includes("github_releases"))).toBe(false);
  });

  test("event ledger row keys delivery_id on the signed-body eventId", async () => {
    const { fetchFn, calls } = makeMock();
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });

    await materialiseEvent(makePrEvent(), k9o);

    const eventCall = calls.find((c) => c.url.includes("github_events/upsert"));
    expect(eventCall).toBeDefined();
    const row = (eventCall?.body as { values: Record<string, unknown> })?.values;
    expect(row?.delivery_id).toBe("sha256:delivery-pr-001");
    expect(row?.event_type).toBe("pull_request");
    expect(row?.action).toBe("opened");
  });

  test("pull_request row has correct composite PK fields", async () => {
    const { fetchFn, calls } = makeMock();
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });

    await materialiseEvent(makePrEvent(), k9o);

    const prCall = calls.find((c) => c.url.includes("github_pull_requests/upsert"));
    expect(prCall).toBeDefined();
    const body = prCall?.body as { values: Record<string, unknown>; conflictTarget: string[] };
    expect(body.values.repository_id).toBe(12345);
    expect(body.values.pr_number).toBe(42);
    expect(body.values.merged).toBe(false);
    expect(body.conflictTarget).toContain("pr_number");
  });
});

describe("materialiseEvent — issues event", () => {
  test("upserts github_issues but NOT github_pull_requests", async () => {
    const { fetchFn, calls } = makeMock();
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });

    const issueEvent: NormalisedEvent = {
      eventType: "issues",
      action: "opened",
      deliveryId: "delivery-iss-001",
      eventId: "sha256:delivery-iss-001",
      repositoryFullName: "acme/api",
      repositoryId: 12345,
      senderLogin: "bob",
      payload: {
        repository: { id: 12345, full_name: "acme/api", owner: { login: "acme", type: "Org" }, html_url: "" },
        issue: {
          number: 7,
          id: 70000,
          state: "open",
          title: "Bug report",
          user: { login: "bob" },
          html_url: "https://github.com/acme/api/issues/7",
          labels: [{ name: "bug" }],
          created_at: "2026-05-20T09:00:00Z",
          updated_at: "2026-05-20T09:00:00Z",
        },
        sender: { login: "bob" },
      },
      receivedAtMs: 1716199000000,
    };

    await materialiseEvent(issueEvent, k9o);

    const upsertUrls = calls.filter((c) => c.url.includes("/tables/")).map((c) => c.url);
    expect(upsertUrls.some((u) => u.includes("github_issues"))).toBe(true);
    expect(upsertUrls.some((u) => u.includes("github_pull_requests"))).toBe(false);
    expect(upsertUrls.some((u) => u.includes("github_releases"))).toBe(false);
  });
});

describe("materialiseEvent — release event", () => {
  test("upserts github_releases with correct release_id conflict target", async () => {
    const { fetchFn, calls } = makeMock();
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });

    const releaseEvent: NormalisedEvent = {
      eventType: "release",
      action: "published",
      deliveryId: "delivery-rel-001",
      eventId: "sha256:delivery-rel-001",
      repositoryFullName: "acme/api",
      repositoryId: 12345,
      senderLogin: "alice",
      payload: {
        repository: { id: 12345, full_name: "acme/api", owner: { login: "acme", type: "Org" }, html_url: "" },
        release: {
          id: 88888,
          tag_name: "v2.0.0",
          name: "v2.0.0",
          draft: false,
          prerelease: false,
          author: { login: "alice" },
          html_url: "https://github.com/acme/api/releases/tag/v2.0.0",
          published_at: "2026-05-20T12:00:00Z",
        },
        sender: { login: "alice" },
      },
      receivedAtMs: 1716202000000,
    };

    await materialiseEvent(releaseEvent, k9o);

    const releaseCall = calls.find((c) => c.url.includes("github_releases/upsert"));
    expect(releaseCall).toBeDefined();
    const body = releaseCall?.body as { values: Record<string, unknown>; conflictTarget: string[] };
    expect(body.values.release_id).toBe(88888);
    expect(body.values.tag_name).toBe("v2.0.0");
    expect(body.conflictTarget).toContain("release_id");
  });
});

describe("materialiseEvent — push event (repo-only)", () => {
  test("upserts github_events + github_repositories only for push", async () => {
    const { fetchFn, calls } = makeMock();
    const k9o = createExtensionClient({ context: TEST_CTX, fetchFn });

    const pushEvent: NormalisedEvent = {
      eventType: "push",
      action: "",
      deliveryId: "delivery-push-001",
      eventId: "sha256:delivery-push-001",
      repositoryFullName: "acme/api",
      repositoryId: 12345,
      senderLogin: "alice",
      payload: {
        repository: {
          id: 12345,
          full_name: "acme/api",
          owner: { login: "acme", type: "Organization" },
          private: false,
          default_branch: "main",
          description: "",
          html_url: "https://github.com/acme/api",
        },
        sender: { login: "alice" },
      },
      receivedAtMs: 1716201000000,
    };

    await materialiseEvent(pushEvent, k9o);

    const upsertUrls = calls.filter((c) => c.url.includes("/tables/")).map((c) => c.url);
    expect(upsertUrls.some((u) => u.includes("github_events"))).toBe(true);
    expect(upsertUrls.some((u) => u.includes("github_repositories"))).toBe(true);
    expect(upsertUrls.some((u) => u.includes("github_pull_requests"))).toBe(false);
    expect(upsertUrls.some((u) => u.includes("github_issues"))).toBe(false);
    expect(upsertUrls.some((u) => u.includes("github_releases"))).toBe(false);
  });
});
