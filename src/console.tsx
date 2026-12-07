/**
 * github: Console UI, served as an iframe from the extension's static bundle (`iframe/console/index.html`).
 *
 * One view, chosen from the `route` the Console sends in k9o:host:context (the tail after /extensions/<slug>/):
 *   orgs/:org_id/state        -> SyncStateDashboard (Architect + Scout)
 * An empty or unknown route shows the same dashboard. Install, connect and disconnect belong to the Console; this page
 * handles no OAuth return and opens no vendor window.
 *
 * The look is the Console's (src/ui: tokens, Button, Pill, Panel, Stat, EmptyState). Calls to this
 * extension's API go through the Console (`host.api`), which makes them as the operator; the iframe holds no token.
 * Outcomes of an action are Console toasts; what stays true on the page is shown in the page.
 */

import { useCallback, useEffect, useRef, useState, type FC } from "react";
import { ApiError, type Host } from "./ui/host.ts";
import { Button, EmptyState, Loading, Notice, PageHeader, Panel, Stat } from "./ui/kit.tsx";

export type ConsoleRouteProps = {
  host: Host;
  params: Record<string, string>;
  searchParams: URLSearchParams;
};

type ConsoleRouteMap = Record<string, FC<ConsoleRouteProps>>;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// Sync state
// ---------------------------------------------------------------------------

type BackfillStatus = "idle" | "queued" | "running" | "completed" | "failed";

type PerResourceState = {
  resource_type: string;
  /** Not sent by `GET /sync/status`: nothing here pages through GitHub. */
  lastCursor?: string;
  events_consumed: number;
  last_event_at?: number;
  backfillStatus?: BackfillStatus;
};

type SyncStateData = {
  installation_id: string;
  accountId?: string;
  lastSyncStartedAt?: number;
  lastSyncCompletedAt?: number;
  per_resource: PerResourceState[];
  /** Each count is read from at most `count_cap` rows. */
  count_cap?: number;
  /** True when any count reached the cap, so it means "that many or more". */
  approximate?: boolean;
  /** Deliveries acknowledged and dropped because their event type is not in the install's Recorded event types setting. */
  dropped_by_flag?: number;
};

type SyncDashboardState =
  | { status: "loading" }
  | { status: "loaded"; data: SyncStateData; rateLimited?: { resetAt: string } }
  | { status: "error"; message: string };

export function _fmtEpoch(ts?: number): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString();
}

const num = (n: number): string => n.toLocaleString();

/** True when there is no installation id to read: the dashboard then makes no API call and shows the empty state. */
export function _needsSelection(id: string | undefined): boolean {
  return !id;
}

const SyncStateDashboard: FC<ConsoleRouteProps> = ({ host, params }) => {
  const orgId = params["org_id"] ?? "";
  const [dash, setDash] = useState<SyncDashboardState>({ status: "loading" });
  const [refreshing, setRefreshing] = useState(false);
  const loaded = useRef<SyncStateData | null>(null);

  const load = useCallback(async () => {
    if (_needsSelection(orgId)) return;
    setRefreshing(true);
    if (!loaded.current) setDash({ status: "loading" });
    try {
      const r = await host.api<SyncStateData>("GET", `/sync/status?installation_id=${encodeURIComponent(orgId)}`);
      loaded.current = r.data;
      setDash({ status: "loaded", data: r.data });
    } catch (e) {
      if (e instanceof ApiError && e.status === 503) {
        const resetAt = String((e.context as { retryAfter?: unknown } | undefined)?.retryAfter ?? "unknown");
        // Keep what was already shown; the notice says why it may be out of date.
        setDash(loaded.current
          ? { status: "loaded", data: loaded.current, rateLimited: { resetAt } }
          : { status: "error", message: `GitHub is rate-limiting requests. Try again after ${resetAt}.` });
      } else {
        setDash({ status: "error", message: errorText(e) });
      }
    } finally {
      setRefreshing(false);
    }
  }, [host, orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Refresh every 30 s while a backfill is queued or running.
  useEffect(() => {
    const id = setInterval(() => {
      if (dash.status === "loaded" && dash.data.per_resource.some((r) => r.backfillStatus === "running" || r.backfillStatus === "queued")) void load();
    }, 30_000);
    return () => clearInterval(id);
  }, [dash, load]);

  const d = dash.status === "loaded" ? dash.data : null;

  if (_needsSelection(orgId)) {
    return (
      <main className="k9o-page">
        <PageHeader title="Sync state" />
        <EmptyState title="No installation selected" description="Open one from the Console to see its sync state." />
      </main>
    );
  }

  return (
    <main className="k9o-page">
      <PageHeader
        title="Sync state"
        sub={orgId ? <>Installation <code>{orgId}</code></> : undefined}
        actions={<Button variant="secondary" loading={refreshing} onClick={load}>Refresh</Button>}
      />

      {dash.status === "error" && <Notice variant="danger" title="Couldn't load the sync state">{dash.message}</Notice>}
      {dash.status === "loading" && <Loading>Loading sync state…</Loading>}

      {dash.status === "loaded" && dash.rateLimited && (
        <Notice variant="warning" title="GitHub is rate-limiting requests">
          The limit resets at {dash.rateLimited.resetAt}. The figures below may be out of date until then.
        </Notice>
      )}

      {d && (
        <>
          <div className="k9o-stats">
            <Stat text label="Installation" value={<code>{d.installation_id}</code>} />
            {d.accountId ? <Stat text label="Account" value={<code>{d.accountId}</code>} /> : null}
            {d.lastSyncStartedAt ? <Stat text label="Last sync started" value={_fmtEpoch(d.lastSyncStartedAt)} /> : null}
            {d.lastSyncCompletedAt ? <Stat text label="Last sync completed" value={_fmtEpoch(d.lastSyncCompletedAt)} /> : null}
            {typeof d.dropped_by_flag === "number" ? <Stat label="Dropped by event setting" value={num(d.dropped_by_flag)} /> : null}
          </div>

          {d.approximate && (
            <Notice variant="info" title="Counts are capped">
              A count of {num(d.count_cap ?? 1000)} means {num(d.count_cap ?? 1000)} or more.
            </Notice>
          )}

          <Panel title="Recorded by resource type" description="Rows recorded from GitHub deliveries, and the newest time seen for each." flush>
            {d.per_resource.every((r) => r.events_consumed === 0) ? (
              <EmptyState
                title="Nothing recorded yet"
                description={
                  d.dropped_by_flag !== undefined && d.dropped_by_flag > 0
                    ? `${num(d.dropped_by_flag)} deliveries were dropped because their event type is not in Recorded event types. Rows appear here after GitHub delivers a listed event type.`
                    : "Rows appear here after GitHub delivers an event to this project."
                }
              />
            ) : (
              <table className="k9o-table">
                <thead>
                  <tr>
                    <th scope="col">Resource type</th>
                    <th scope="col" className="k9o-num">Events</th>
                    <th scope="col">Last event</th>
                  </tr>
                </thead>
                <tbody>
                  {d.per_resource.map((r) => {
                    return (
                      <tr key={r.resource_type}>
                        <td className="k9o-primary"><code>{r.resource_type}</code></td>
                        <td className="k9o-num">{num(r.events_consumed)}</td>
                        <td className="k9o-meta">{_fmtEpoch(r.last_event_at)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Panel>
        </>
      )}
    </main>
  );
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** Keys match manifest.surfaces.console.routes. */
export const CONSOLE_ROUTES_MAP: ConsoleRouteMap = {
  "/extensions-admin/github/orgs/:org_id/state": SyncStateDashboard,
};

/** The views the iframe serves. The Console owns install, so there is no install view. */
export type ResolvedRoute = { view: "state"; params: Record<string, string> };

/**
 * Resolves the Console's `route` string (tail after /extensions/<slug>/; empty for root) to a view. Leading and trailing
 * slashes are ignored. A missing, empty or unknown route is the state dashboard, with no org id.
 */
export function _resolveRoute(route: string | undefined): ResolvedRoute {
  const clean = (route ?? "").replace(/^\/+|\/+$/g, "");
  const m = /^orgs\/([^/?#]+)\/state$/.exec(clean);
  if (m) {
    let id = m[1] ?? "";
    try { id = decodeURIComponent(id); } catch { /* keep the raw segment */ }
    return { view: "state", params: { org_id: id } };
  }
  return { view: "state", params: {} };
}

/** The page: follows the host's route, re-resolving when the Console sends a new one. */
export const ConsoleApp: FC<{ host: Host }> = ({ host }) => {
  const [route, setRoute] = useState<string | undefined>(() => host.getRoute());
  useEffect(() => host.onRoute(setRoute), [host]);
  const r = _resolveRoute(route);
  return <SyncStateDashboard key={r.params["org_id"] ?? ""} host={host} params={r.params} searchParams={new URLSearchParams()} />;
};

export { SyncStateDashboard };
export type { SyncStateData, PerResourceState, BackfillStatus };
