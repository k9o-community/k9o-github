/**
 * Console UI tests — route registration + critical component render paths.
 *
 * Bun test environment: no DOM (typeof window === "undefined").
 * Tests cover:
 *   - Exported component identity + type
 *   - CONSOLE_ROUTES_MAP keys matching manifest.surfaces.console.routes
 *   - React.createElement smoke tests (VDOM only; no render)
 *   - SyncStateData / BackfillStatus type surface
 */

import { describe, expect, test } from "bun:test";
import React from "react";
import {
  SyncStateDashboard,
  CONSOLE_ROUTES_MAP,
} from "../src/console.tsx";
import type { SyncStateData, BackfillStatus } from "../src/console.tsx";
import type { Host } from "../src/ui/host.ts";

// ---------------------------------------------------------------------------
// Route registration
// ---------------------------------------------------------------------------

describe("CONSOLE_ROUTES_MAP — route keys match manifest declaration", () => {
  test("the install route is not served by the iframe", () => {
    expect("/extensions-admin/github/install" in CONSOLE_ROUTES_MAP).toBe(false);
  });

  test("sync state dashboard route is declared", () => {
    expect("/extensions-admin/github/orgs/:org_id/state" in CONSOLE_ROUTES_MAP).toBe(true);
  });

  test("route map has exactly 1 route", () => {
    expect(Object.keys(CONSOLE_ROUTES_MAP)).toHaveLength(1);
  });

  test("sync state route maps to SyncStateDashboard component", () => {
    expect(CONSOLE_ROUTES_MAP["/extensions-admin/github/orgs/:org_id/state"]).toBe(SyncStateDashboard);
  });
});

// ---------------------------------------------------------------------------
// Component identity
// ---------------------------------------------------------------------------

describe("Component exports", () => {
  test("SyncStateDashboard is a function component", () => {
    expect(typeof SyncStateDashboard).toBe("function");
  });
});

// ---------------------------------------------------------------------------
// React.createElement smoke tests (VDOM — no DOM render required)
// ---------------------------------------------------------------------------

const MOCK_SEARCH = new URLSearchParams();
const MOCK_PARAMS: Record<string, string> = {};
const MOCK_HOST = {} as unknown as Host;

describe("React.createElement smoke tests", () => {
  test("SyncStateDashboard createElement — orgId param", () => {
    const el = React.createElement(SyncStateDashboard, {
      host: MOCK_HOST,
      params: { org_id: "test-org-42" },
      searchParams: MOCK_SEARCH,
    });
    expect(el).toBeDefined();
    expect(el.type).toBe(SyncStateDashboard);
    expect(el.props.params["org_id"]).toBe("test-org-42");
  });
});

// ---------------------------------------------------------------------------
// Type surface smoke (compile-time; runtime noop)
// ---------------------------------------------------------------------------

test("SyncStateData type surface compiles correctly", () => {
  const data: SyncStateData = {
    installation_id: "inst_test",
    accountId: "acct_test",
    per_resource: [
      {
        resource_type: "pull_requests",
        lastCursor: "cursor_abc",
        events_consumed: 42,
        backfillStatus: "completed" as BackfillStatus,
      },
    ],
  };
  expect(data.installation_id).toBe("inst_test");
  expect(data.per_resource[0]?.backfillStatus).toBe("completed");
});

test("SyncStateData carries dropped_by_flag as a number only", () => {
  const data: SyncStateData = { installation_id: "inst_test", per_resource: [], dropped_by_flag: 4 };
  expect(data.dropped_by_flag).toBe(4);
});

// ---------------------------------------------------------------------------
// Iframe route choice + Console host bridge
// ---------------------------------------------------------------------------

import { _resolveRoute, _fmtEpoch } from "../src/console.tsx";
import { createHost, applyTheme, ApiError } from "../src/ui/host.ts";

describe("_resolveRoute — view from the Console's route string", () => {
  test("the state page carries its org id", () => {
    expect(_resolveRoute("orgs/4821/state")).toEqual({ view: "state", params: { org_id: "4821" } });
    expect(_resolveRoute("orgs/acme%2F2/state")).toEqual({ view: "state", params: { org_id: "acme/2" } });
  });
  test("leading and trailing slashes are ignored", () => {
    expect(_resolveRoute("/orgs/4821/state/").params).toEqual({ org_id: "4821" });
    expect(_resolveRoute("//orgs/4821/state//").params).toEqual({ org_id: "4821" });
  });
  test("absent, empty and unknown routes are the state dashboard with no org", () => {
    for (const r of [undefined, "", "/", "install", "orgs/4821", "orgs//state", "orgs/1/state/extra"]) {
      expect(_resolveRoute(r)).toEqual({ view: "state", params: {} });
    }
  });
  test("a malformed escape keeps the raw segment", () => {
    expect(_resolveRoute("orgs/%E0%A4%A/state").params).toEqual({ org_id: "%E0%A4%A" });
  });
});

test("_fmtEpoch shows a dash for a missing time", () => {
  expect(_fmtEpoch(undefined)).toBe("—");
});

type Listener = (e: { source: unknown; origin: string; data: unknown }) => void;
function fakeWindow() {
  const listeners: Listener[] = [];
  const sent: { msg: any; origin: string }[] = [];
  const parent = { postMessage: (msg: unknown, origin: string) => sent.push({ msg, origin }) };
  const win = {
    parent,
    document: { documentElement: { classList: { add() {}, remove() {} }, style: { setProperty() {} } } },
    addEventListener: (_: string, l: Listener) => listeners.push(l),
    removeEventListener: () => {},
  };
  const deliver = (origin: string, data: unknown, source: unknown = parent) => listeners.forEach((l) => l({ source, origin, data }));
  return { win: win as unknown as Window, sent, deliver };
}

describe("createHost — Console bridge", () => {
  test("acks the context, pins the Console origin and sends nothing to '*'", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    await host.whenReady();
    expect(sent[0]).toEqual({ msg: { type: "k9o:ext:ack" }, origin: "https://console.example" });
    host.toast("success", "Done.");
    expect(sent[1]?.origin).toBe("https://console.example");
    expect(sent.every((s) => s.origin !== "*")).toBe(true);
  });

  test("an api call resolves with the host's answer and rejects with its error", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const ok = host.api("GET", "/sync/status");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: { a: 1 } } });
    expect(await ok).toEqual({ status: 200, data: { a: 1 } });

    const bad = host.api("POST", "/sync/status", {});
    const id2 = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id2, ok: false, status: 503, error: { code: "X", message: "down" } } });
    await expect(bad).rejects.toMatchObject({ code: "X", status: 503, message: "down" });
  });

  test("a reply from another origin or another window is ignored", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const p = host.api("GET", "/x");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    const reply = { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: {} } };
    deliver("https://evil.example", reply);
    deliver("https://console.example", reply, {});
    let settled = false;
    void p.then(() => (settled = true), () => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    host.dispose();
    await expect(p).rejects.toBeInstanceOf(ApiError);
  });

  test("parses the route from the context, and tells subscribers only when it changes", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: (string | undefined)[] = [];
    host.onRoute((r) => seen.push(r));
    expect(host.getRoute()).toBeUndefined();
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "orgs/9/state" } });
    await host.whenReady();
    expect(host.getRoute()).toBe("orgs/9/state");
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "orgs/9/state" } });
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "" } });
    expect(host.getRoute()).toBe("");
    expect(seen).toEqual(["orgs/9/state", ""]);
  });

  test("an absent or non-string route is undefined", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    expect(host.getRoute()).toBeUndefined();
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: 5 } });
    expect(host.getRoute()).toBeUndefined();
  });

  test("unsubscribe stops route callbacks", () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    let n = 0;
    const off = host.onRoute(() => n++);
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "a" } });
    off();
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "b" } });
    expect(n).toBe(1);
  });

  test("refuses to call before the Console has answered", async () => {
    const { win } = fakeWindow();
    await expect(createHost(win).api("GET", "/x")).rejects.toMatchObject({ code: "API_NO_HOST" });
  });
});

test("applyTheme writes only custom properties", () => {
  const set: Record<string, string> = {};
  const cls = new Set<string>();
  const root = { style: { setProperty: (k: string, v: string) => (set[k] = v) }, classList: { add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c) } } as unknown as HTMLElement;
  applyTheme(root, { tokens: { "--color-text-primary": "#fff", color: "red" }, theme: "dark" });
  expect(set).toEqual({ "--color-text-primary": "#fff" });
  expect(cls.has("dark")).toBe(true);
});

// ---------------------------------------------------------------------------
// No id: empty state, no API call
// ---------------------------------------------------------------------------

import { _needsSelection } from "../src/console.tsx";
// @ts-expect-error react-dom/server ships no types here (only the client entry is declared in src/ui)
import { renderToStaticMarkup } from "react-dom/server";

describe("dashboard without an installation id", () => {
  const countingHost = () => {
    const calls: unknown[][] = [];
    const host = { api: async (...a: unknown[]) => { calls.push(a); return { data: {} }; }, toast() {} } as unknown as Host;
    return { host, calls };
  };

  test("_needsSelection is true for an empty or missing id only", () => {
    expect(_needsSelection("")).toBe(true);
    expect(_needsSelection(undefined)).toBe(true);
    expect(_needsSelection("inst_1")).toBe(false);
  });

  test("an empty id shows the empty state, no actions, and issues no api() call", () => {
    const { host, calls } = countingHost();
    const html = renderToStaticMarkup(React.createElement(SyncStateDashboard, { host, params: {}, searchParams: MOCK_SEARCH }));
    expect(html).toContain("No installation selected");
    expect(html).toContain("Open one from the Console to see its sync state.");
    expect(html).not.toContain("Run backfill");
    expect(html).not.toContain("Rotate token");
    expect(calls).toHaveLength(0);
  });

  test("with an id the dashboard renders its page, not the empty state", () => {
    const { host } = countingHost();
    const html = renderToStaticMarkup(React.createElement(SyncStateDashboard, { host, params: { org_id: "inst_1" }, searchParams: MOCK_SEARCH }));
    expect(html).not.toContain("No installation selected");
    expect(html).toContain("inst_1");
  });
});

test("the status response shape the route sends fits SyncStateData with no backfill, cursor or account", () => {
  const data: SyncStateData = {
    installation_id: "inst_1",
    per_resource: [{ resource_type: "events", events_consumed: 0 }],
    count_cap: 1000,
    approximate: false,
  };
  expect(data.accountId).toBeUndefined();
  expect(data.per_resource[0]?.lastCursor).toBeUndefined();
});
