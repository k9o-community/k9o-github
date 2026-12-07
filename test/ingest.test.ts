import { describe, expect, test } from "bun:test";
import { ingestDelivery, rowWithKey, ledgerPayload, type IngestTables } from "../src/ingest.ts";
import { sha256Hex } from "../src/webhook.ts";

type Row = Record<string, unknown>;

/** In-memory `tables` honouring the conflict target, with an injectable failure. */
function fakeTables(opts: { failOn?: string } = {}) {
  const store = new Map<string, Row[]>();
  const calls: string[] = [];
  const tables: IngestTables = {
    async upsert(name, row, o) {
      calls.push(name);
      if (opts.failOn === name) throw new Error(`boom:${name}`);
      const rows = store.get(name) ?? [];
      const key = o?.conflictTarget ?? [];
      const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] === row[k]));
      if (i >= 0) rows[i] = row;
      else rows.push(row);
      store.set(name, rows);
      return { rowCount: 1 };
    },
    async query(name, filter) {
      const rows = (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      return { rows };
    },
  };
  return { tables, store, calls };
}

/** Like fakeTables but `query` IGNORES its filter and returns every stored row (the gateway bug). */
function filterIgnoringTables() {
  const f = fakeTables();
  const tables: IngestTables = {
    upsert: f.tables.upsert,
    async query(name) {
      return { rows: [...(f.store.get(name) ?? [])] };
    },
  };
  return { ...f, tables };
}

const repository = {
  id: 100,
  full_name: "acme/api",
  owner: { login: "acme", type: "Organization" },
  private: true,
  default_branch: "trunk",
  description: "the api",
  html_url: "https://github.com/acme/api",
  pushed_at: "2026-01-01T00:00:00Z",
};
const sender = { login: "octo" };

const prBody = {
  action: "opened",
  repository,
  sender,
  pull_request: {
    id: 9001,
    number: 7,
    state: "open",
    merged: false,
    title: "Add thing",
    user: { login: "octo" },
    head: { ref: "feat" },
    base: { ref: "main" },
    html_url: "https://github.com/acme/api/pull/7",
    created_at: "2026-01-02T00:00:00Z",
    updated_at: "2026-01-03T00:00:00Z",
  },
};
const issueBody = {
  action: "opened",
  repository,
  sender,
  issue: {
    id: 5001,
    number: 3,
    state: "open",
    title: "Bug",
    user: { login: "octo" },
    html_url: "https://github.com/acme/api/issues/3",
    labels: [{ name: "bug" }, { name: "p1" }],
    created_at: "2026-01-02T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
  },
};
const releaseBody = {
  action: "published",
  repository,
  sender,
  release: {
    id: 77,
    tag_name: "v1.0.0",
    name: "One",
    draft: false,
    prerelease: true,
    author: { login: "octo" },
    html_url: "https://github.com/acme/api/releases/v1.0.0",
    published_at: "2026-01-04T00:00:00Z",
  },
};

const delivery = (obj: unknown, event: string, deliveryId = "gw1", ghDelivery = "guid-1") => ({
  deliveryId,
  body: JSON.stringify(obj),
  json: obj,
  headers: { "X-GitHub-Event": event, "X-GitHub-Delivery": ghDelivery },
});

describe("ingestDelivery", () => {
  test("applies a pull_request event: repo + PR rows, ledger row last, keyed on the body hash", async () => {
    const { tables, store, calls } = fakeTables();
    const d = delivery(prBody, "pull_request");
    const id = `sha256:${await sha256Hex(d.body)}`;
    const r = await ingestDelivery(d, tables, 1_700_000_100_000);
    expect(r).toEqual({
      status: "applied",
      event_id: id,
      event_type: "pull_request",
      tables_written: ["github_repositories", "github_pull_requests", "github_events"],
    });
    expect(calls[calls.length - 1]).toBe("github_events");
    expect(store.get("github_repositories")?.[0]).toMatchObject({
      repository_id: 100,
      full_name: "acme/api",
      owner_type: "Organization",
      is_private: true,
      default_branch: "trunk",
      pushed_at_seconds: Math.floor(Date.parse("2026-01-01T00:00:00Z") / 1000),
      last_event_at: new Date(1_700_000_100_000).toISOString(),
    });
    expect(store.get("github_pull_requests")?.[0]).toMatchObject({
      repository_id: 100,
      pr_number: 7,
      global_id: 9001,
      state: "open",
      merged: false,
      head_ref: "feat",
      base_ref: "main",
    });
    expect(store.get("github_events")?.[0]).toMatchObject({
      delivery_id: id,
      event_type: "pull_request",
      action: "opened",
      repository_id: 100,
    });
  });

  test("no GitHub login of a person is stored in any table: no sender, owner or author column or value", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(delivery(prBody, "pull_request"), tables);
    await ingestDelivery(delivery(issueBody, "issues"), tables);
    await ingestDelivery(delivery(releaseBody, "release"), tables);
    for (const [name, rows] of store) {
      for (const row of rows) {
        for (const col of ["sender_login", "owner_login", "author_login", "account_login"]) expect([name, col, col in row]).toEqual([name, col, false]);
        expect(JSON.stringify(row)).not.toContain("octo");
      }
    }
  });

  test("issues and release events land in their own tables", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(delivery(issueBody, "issues"), tables);
    await ingestDelivery(delivery(releaseBody, "release"), tables);
    expect(store.get("github_issues")?.[0]).toMatchObject({
      repository_id: 100,
      issue_number: 3,
      global_id: 5001,
      labels: ["bug", "p1"],
    });
    expect(store.get("github_releases")?.[0]).toMatchObject({
      repository_id: 100,
      release_id: 77,
      tag_name: "v1.0.0",
      prerelease: true,
      published_at_seconds: Math.floor(Date.parse("2026-01-04T00:00:00Z") / 1000),
    });
    expect(store.get("github_events")?.length).toBe(2);
  });

  test("an issue that is really a pull request is not written to github_issues", async () => {
    const { tables, store } = fakeTables();
    const body = { ...issueBody, issue: { ...issueBody.issue, pull_request: { url: "x" } } };
    await ingestDelivery(delivery(body, "issues"), tables);
    expect(store.get("github_issues")).toBeUndefined();
  });

  test("the same signed body twice (different gateway and header delivery ids) has one effect", async () => {
    const { tables, store } = fakeTables();
    const first = await ingestDelivery(delivery(prBody, "pull_request", "gw1", "guid-1"), tables);
    const second = await ingestDelivery(delivery(prBody, "pull_request", "gw2", "guid-2"), tables);
    expect(second).toMatchObject({ status: "duplicate" });
    expect((second as { event_id: string }).event_id).toBe((first as { event_id: string }).event_id);
    expect(store.get("github_pull_requests")?.length).toBe(1);
    expect(store.get("github_events")?.length).toBe(1);
  });

  test("a failure on the ledger write leaves no ledger row, so the retry re-applies and completes", async () => {
    const failing = fakeTables({ failOn: "github_events" });
    await expect(ingestDelivery(delivery(prBody, "pull_request"), failing.tables)).rejects.toThrow("boom:github_events");
    expect(failing.store.get("github_events")).toBeUndefined();
    expect(failing.store.get("github_pull_requests")?.length).toBe(1);

    const retry = fakeTables();
    for (const [k, v] of failing.store) retry.store.set(k, v);
    const r = await ingestDelivery(delivery(prBody, "pull_request", "gw-retry"), retry.tables);
    expect(r.status).toBe("applied");
    expect(retry.store.get("github_pull_requests")?.length).toBe(1);
    expect(retry.store.get("github_events")?.length).toBe(1);
  });

  test("an event whose payload lacks the shape its (unsigned) header label implies is ledgered as unknown, not materialised", async () => {
    const { tables, store } = fakeTables();
    // a signed pull_request body replayed under an `issues` label: no `issue` object
    const r = await ingestDelivery(delivery(prBody, "issues"), tables);
    expect(r).toMatchObject({ status: "applied", event_type: "unknown" });
    expect(store.get("github_issues")).toBeUndefined();
    expect(store.get("github_pull_requests")).toBeUndefined();
    // the repository object is part of the signed body, so its row is still written
    expect(store.get("github_events")?.length).toBe(1);
  });

  test("an unknown event type is ledgered as 'unknown' with no entity row", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestDelivery(
      delivery({ action: "x", sender, data: {} }, "some_future_event"),
      tables,
    );
    expect(r).toMatchObject({ status: "applied", event_type: "unknown", tables_written: ["github_events"] });
    expect(store.get("github_repositories")).toBeUndefined();
    expect(store.get("github_pull_requests")).toBeUndefined();
    expect(store.get("github_issues")).toBeUndefined();
    expect(store.get("github_releases")).toBeUndefined();
    expect(store.get("github_events")?.[0]).toMatchObject({ event_type: "unknown" });
  });

  test("header names are matched case-insensitively", async () => {
    const { tables } = fakeTables();
    const d = { ...delivery(prBody, "x"), headers: { "x-github-event": "pull_request" } };
    expect(await ingestDelivery(d, tables)).toMatchObject({ event_type: "pull_request" });
  });

  test("a signed body that is not a JSON object is acknowledged and ignored, never thrown", async () => {
    const { tables, calls } = fakeTables();
    expect(await ingestDelivery({ deliveryId: "d", body: "not json" }, tables)).toEqual({
      status: "ignored",
      reason: "body is not a JSON object",
    });
    expect(await ingestDelivery({ deliveryId: "d", body: "[1,2]", json: [1, 2] }, tables)).toMatchObject({
      status: "ignored",
    });
    expect(await ingestDelivery({ deliveryId: "d", body: "null" }, tables)).toMatchObject({ status: "ignored" });
    expect(calls).toEqual([]);
  });

  test("only this repo's github_* tables are touched", async () => {
    const { tables, calls } = fakeTables();
    await ingestDelivery(delivery(prBody, "pull_request"), tables);
    await ingestDelivery(delivery(issueBody, "issues"), tables);
    await ingestDelivery(delivery(releaseBody, "release"), tables);
    const allowed = new Set([
      "github_events",
      "github_repositories",
      "github_pull_requests",
      "github_issues",
      "github_releases",
    ]);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => allowed.has(c))).toBe(true);
  });
});

describe("ledgerPayload / ledger reduction", () => {
  const SECRET_EMAIL = "author-secret-7f3a@leak.example";
  const SECRET_MSG = "commit-message-secret-91bd";
  const SECRET_ISSUE = "issue-body-secret-44ce";
  const SECRET_COMMENT = "comment-body-secret-b20e";

  test("keeps exactly the four keys, none a person", () => {
    const out = ledgerPayload("issues", "opened", issueBody);
    expect(Object.keys(out).sort()).toEqual(["action", "event_type", "number_or_id", "repository_id"]);
    expect(out).toEqual({
      event_type: "issues",
      action: "opened",
      repository_id: 100,
      number_or_id: 3,
    });
    expect(ledgerPayload("release", "published", releaseBody)["number_or_id"]).toBe(77);
    expect(ledgerPayload("pull_request", "opened", prBody)["number_or_id"]).toBe(7);
    expect(ledgerPayload("push", "", {})).toEqual({
      event_type: "push",
      action: "",
      repository_id: null,
      number_or_id: null,
    });
  });

  test("ledger rows never carry commit emails, commit messages, issue or comment bodies", async () => {
    const pushBody = {
      repository,
      sender,
      commits: [
        { message: SECRET_MSG, author: { email: SECRET_EMAIL, name: "A" }, committer: { email: SECRET_EMAIL } },
      ],
    };
    const issueWithBody = { ...issueBody, issue: { ...issueBody.issue, body: SECRET_ISSUE } };
    const commentBody = {
      action: "created",
      repository,
      sender,
      issue: { ...issueBody.issue, body: SECRET_ISSUE },
      comment: { id: 1, body: SECRET_COMMENT },
    };
    for (const [obj, ev] of [
      [pushBody, "push"],
      [issueWithBody, "issues"],
      [commentBody, "issue_comment"],
    ] as const) {
      const { tables, store } = fakeTables();
      await ingestDelivery(delivery(obj, ev), tables, 1_700_000_100_000);
      const ledger = JSON.stringify(store.get("github_events"));
      for (const secret of [SECRET_EMAIL, SECRET_MSG, SECRET_ISSUE, SECRET_COMMENT]) {
        expect(ledger).not.toContain(secret);
      }
    }
  });

  test("entity rows still get their fields from the in-memory payload", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(delivery(issueBody, "issues"), tables, 1_700_000_100_000);
    expect(store.get("github_issues")?.[0]).toMatchObject({ title: "Bug", state: "open", issue_number: 3, repository_id: 100 });
    expect(store.get("github_repositories")?.[0]).toMatchObject({ full_name: "acme/api" });
    expect(store.get("github_events")?.[0]?.["payload"]).toEqual({
      event_type: "issues",
      action: "opened",
      repository_id: 100,
      number_or_id: 3,
    });
  });
});

describe("ingestDelivery with a gateway that ignores the query filter", () => {
  test("a brand-new event is applied (not duplicate) although query returns another stored row", async () => {
    const { tables, store } = filterIgnoringTables();
    store.set("github_events", [{ delivery_id: "sha256:other" }]);
    const d = delivery(prBody, "pull_request");
    const id = `sha256:${await sha256Hex(d.body)}`;
    const r = await ingestDelivery(d, tables, 1_700_000_100_000);
    expect(r.status).toBe("applied");
    expect(store.get("github_pull_requests")?.length).toBe(1);
    expect(store.get("github_events")?.map((x) => x["delivery_id"])).toEqual(["sha256:other", id]);
  });

  test("an already-ledgered event is a duplicate when its key is among the returned rows", async () => {
    const { tables, store } = filterIgnoringTables();
    const d = delivery(prBody, "pull_request");
    const id = `sha256:${await sha256Hex(d.body)}`;
    store.set("github_events", [{ delivery_id: "sha256:other" }, { delivery_id: id }]);
    expect(await ingestDelivery(d, tables)).toEqual({ status: "duplicate", event_id: id });
    expect(store.get("github_pull_requests")).toBeUndefined();
  });

  test("rowWithKey requires every filter column to match", () => {
    expect(rowWithKey([{ a: 1, b: 2 }], { a: 1, b: 3 })).toBeNull();
    expect(rowWithKey([{ a: 0 }, { a: 1, b: 2 }], { a: 1, b: 2 })).toEqual({ a: 1, b: 2 });
  });
});
