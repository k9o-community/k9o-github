/**
 * github: GitHub webhooks in, and a closed set of GitHub API calls out.
 *
 * Inbound: the platform gateway verifies the `X-Hub-Signature-256` HMAC-SHA256 signature (scheme `github-hmac-sha256`)
 * and the extension records repositories, pull requests, issues and releases in the project's own tables. The install's
 * `enabled_event_types` setting decides which event types are recorded; the others are acknowledged and counted.
 *
 * Outbound: eight operator routes, each one GitHub call through the platform's egress on the `github-api` role. The
 * credential is bound to the install in the Console and added by the platform; the extension holds none. The sandbox
 * function `host` serves the webhook path, the status route and the outbound routes.
 *
 * Schema (k9o_<proj_id>_ext_github):
 *   - github_events: event ledger (ids and event names only)
 *   - github_repositories, github_pull_requests, github_issues, github_releases: the recorded entities
 *   - github_rate_counters: calls made in a minute, for `outbound_api_rate_limit_per_minute`
 *   - github_dropped_counts: one integer per event type that was acknowledged and dropped
 *
 * Error codes: GITHUB_* for the extension's own, K9O_* where the platform's meaning applies.
 * The slug is `github`; the `k9o-` prefix is the repository name only.
 */

import type { Manifest } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";

type GithubManifest = Omit<Manifest, "requires"> & {
  readonly requires: ReadonlyArray<{
    readonly role: string;
    readonly shape: "oauth2_authorization_code";
    readonly credential_source: "install";
    readonly issuer: "github";
    readonly destination_hosts: readonly string[];
    readonly oauth: { readonly provider: "github"; readonly scopes: readonly string[] };
  }>;
};

export const GITHUB_ROLE = "github-api";

export const manifest: GithubManifest = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "github",
  name: "GitHub",
  version: "1.5.3",
  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev"
  },
  description:
    "Records GitHub repositories, issues, pull requests and releases from webhook deliveries in the project's own tables, and gives operators eight GitHub calls: pull requests, issues, releases, workflow runs and a repository list.",

  // The GitHub credential, bound to the install in the Console (the issuer registry lists `oauth2_authorization_code` as the only shape for
  // issuer `github`). Core holds it and adds it to each request; the extension names the request url and sets no credential header.
  requires: [
    {
      role: GITHUB_ROLE,
      shape: "oauth2_authorization_code",
      credential_source: "install",
      issuer: "github",
      destination_hosts: ["api.github.com"],
      oauth: { provider: "github", scopes: ["repo", "read:org"] },
    },
  ],

  // Read per call from this install's own settings (`GET /config`); a setting that cannot be read refuses the call.
  install_config: [
    {
      key: "workflow_dispatch_enabled",
      label: "Workflow dispatch",
      description: "Allow operators to start GitHub Actions workflow runs through this extension. Off by default; while it is off, a dispatch is refused before anything is sent to GitHub.",
      type: "boolean",
      default: false,
      protected: true,
    },
    {
      key: "enabled_event_types",
      label: "Recorded event types",
      description: "The GitHub event types this extension records. A delivery of any other type is acknowledged and counted, and nothing is stored. pull_request_review, issue_comment and workflow_run are recorded only when listed.",
      type: "list",
      default: ["push", "pull_request", "issues", "release"],
      values: ["push", "repository", "pull_request", "pull_request_review", "issues", "issue_comment", "release", "workflow_run"],
      value_labels: {
        push: "Code pushes",
        repository: "Repository changes",
        pull_request: "Pull request activity",
        pull_request_review: "Pull request reviews",
        issues: "Issue activity",
        issue_comment: "Issue and pull request comments",
        release: "Releases published",
        workflow_run: "Workflow runs",
      },
      max_items: 8,
      protected: true,
    },
    {
      key: "outbound_api_rate_limit_per_minute",
      label: "GitHub calls per minute",
      description: "The most GitHub calls this install makes in one minute. Calls over the limit are refused without being sent. -1 turns the limit off.",
      type: "integer",
      default: 60,
      min: 1,
      max: 100000,
      sentinels: [-1],
      protected: true,
    },
  ],

  permissions: [
    // The outbound calls: core adds the credential and checks the destination.
    { domain: "egress", action: "authenticated_send", qualifier: [GITHUB_ROLE] },
    {
      domain: "webhooks",
      action: "subscribe",
      // 7 canonical event types.
      // Signature scheme: github-hmac-sha256 (X-Hub-Signature-256), verified by the gateway.
      qualifier: [
        // push / repository activity
        "github.push.received",
        "github.repository.created",
        // pull_request lifecycle
        "github.pull_request.opened",
        "github.pull_request.synchronize",
        "github.pull_request.closed",
        "github.pull_request.merged",
        "github.pull_request.reopened",
        "github.pull_request.review_requested",
        // pull_request_review
        "github.pull_request_review.submitted",
        // issues lifecycle
        "github.issues.opened",
        "github.issues.closed",
        "github.issues.reopened",
        "github.issues.labeled",
        // issue_comment
        "github.issue_comment.created",
        // release lifecycle
        "github.release.published",
        "github.release.edited",
        "github.release.deleted",
        // workflow_run lifecycle
        "github.workflow_run.requested",
        "github.workflow_run.in_progress",
        "github.workflow_run.completed",
      ],
    },
    { domain: "tables", action: "read", qualifier: "_self" },
    { domain: "tables", action: "write", qualifier: "_self" },
    { domain: "tables", action: "schema", qualifier: "_self" },
  ],
  external_endpoints: [
    {
      method: "GET",
      path: "/sync/status",
      auth: "operator-jwt",
      min_role: "PROJECT_VIEWER",
      description:
        "Console status: counts of recorded events, repositories, pull requests, issues and releases (approximate, capped at 1000 rows each), and dropped_by_flag, the deliveries dropped because their event type is not enabled. Makes no GitHub call.",
    },
    {
      method: "POST",
      path: "/pulls",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Create a pull request from owner, repo, title, head, base and optional body and draft. One GitHub call.",
    },
    {
      method: "POST",
      path: "/pulls/:number/merge",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Merge a pull request, with an optional merge method, commit title and commit message. One GitHub call.",
    },
    {
      method: "POST",
      path: "/issues",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Create an issue from owner, repo, title and optional body and labels. One GitHub call.",
    },
    {
      method: "POST",
      path: "/issues/:number/comments",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Add a comment to an issue or pull request. One GitHub call.",
    },
    {
      method: "POST",
      path: "/issues/:number/close",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Close an issue, with an optional reason. One GitHub call.",
    },
    {
      method: "POST",
      path: "/releases",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Create a release from a tag name and optional name, body, target, draft and prerelease. One GitHub call.",
    },
    {
      method: "POST",
      path: "/actions/dispatch",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Start a workflow run with up to 10 string inputs. Refused when the Workflow dispatch setting is off. One GitHub call.",
    },
    {
      method: "GET",
      path: "/repos",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "List one page of an owner's repositories (at most 100). One GitHub call.",
    },
  ],
  surfaces: {
    console: {
      // Console UI surfaces.
      // Routes declared now for platform registration.
      routes: [
        "/extensions-admin/github/install",
        "/extensions-admin/github/orgs/:org_id/state",
      ],
      bundle: "./dist/console.js",
      iframe_path: "iframe/console/index.html",
    },
    // `function` names the sandbox function that hosts the webhook frame.
    runtime_api: { spec: "./openapi.yaml", function: "host" },
    background_logic: {
      runtime_tier: "wasm",
      functions: [
        {
          name: "host",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "function/main.ts",
          description: "Hosts the verified GitHub webhook frame; stateless, writes github_* tables.",
        },
      ],
    },
  },
  // Gateway-verified inbound webhook. No timestamp_header: GitHub signs no timestamp.
  // No `hooks` declared. The official validator requires surfaces.runtime_api.function
  // when webhook_ingress is declared; `host` above is that function (packaged image
  // pending the signing chain).
  webhook_ingress: [
    {
      path: "/github",
      signature_scheme: "github-hmac-sha256",
      signature_header: "X-Hub-Signature-256",
      signing_secret_ref: "kibo://webhook-secrets/github",
      enabled: true,
    },
  ],
  schema: {
    tables: [
      "github_events",
      "github_repositories",
      "github_pull_requests",
      "github_issues",
      "github_releases",
      "github_rate_counters",
      "github_dropped_counts",
    ],
    migrations: "./migrations/",
  },
  // Personal data, one entry per table. GitHub returns no email in the events this extension reads, and a
  // GitHub login is never a subject, so the tables keep no sender, owner or author login at all.
  personal_data: [
    {
      table: "github_events",
      no_personal_data: true,
      reviewed_columns: [{ name: "payload", reason: "ledgerPayload keeps the event name, action, repository id and the item number only; no person" }],
    },
    { table: "github_repositories", no_personal_data: true },
    { table: "github_pull_requests", no_personal_data: true },
    {
      table: "github_issues",
      no_personal_data: true,
      reviewed_columns: [{ name: "labels", reason: "the repository's label names on the issue; no data about a person" }],
    },
    { table: "github_releases", no_personal_data: true },
    { table: "github_rate_counters", no_personal_data: true },
    { table: "github_dropped_counts", no_personal_data: true },
  ],
  // No pricing block: a flat_rate must be greater than zero and these connectors are free at launch; see the stripe manifest.
  attribution: {
    built_by: "kilimanjaro",
    featured: true,
  },
  listing: {
    tagline: "GitHub repositories, issues, pull requests and releases.",
    description: `**Records GitHub webhook deliveries in your project, and makes eight GitHub calls for operators.** The platform gateway verifies each delivery's HMAC-SHA256 \`X-Hub-Signature-256\` signature before this extension sees it. A delivery whose payload does not fit its event name is ledgered as \`unknown\` and nothing else is written.

Verified deliveries are recorded in the project's own tables: \`github_repositories\` (keyed by numeric repository ID, stable across renames), \`github_pull_requests\`, \`github_issues\` (the legacy issue-is-actually-a-PR quirk is handled) and \`github_releases\`. The **Recorded event types** setting lists the event types that are recorded (push, pull_request, issues and release by default); a delivery of any other type is acknowledged and counted, and nothing is stored for it. The \`github_events\` ledger keeps ids and event names only, keyed by a hash of the signed body for redelivery dedupe. Comment text is not stored. A release deleted in GitHub keeps its stored row.

Operators with the project role PROJECT_ADMIN can create and merge pull requests, create, comment on and close issues, create releases, start a workflow run and list an owner's repositories. Each route makes one GitHub call through the platform's credential egress, with the \`github-api\` credential you bind to the install in the Console; this extension never holds it. A call is built only from the fields the route lists, within GitHub's own limits, and the answer carries ids, numbers, state, page addresses and times only. Starting a workflow run is off until you turn on **Workflow dispatch**, and **GitHub calls per minute** (60 by default, -1 for no limit) caps what this install sends; calls over the limit are refused without being sent.

The GitHub credential is bound through GitHub's own sign-in and asks for two scopes: \`repo\` (read and write access to the repositories you can reach, including private ones) and \`read:org\` (read your organization membership). It works with github.com only; GitHub Enterprise Server is not supported.`,
    categories_secondary: ["developer-tools", "source-control"],
    keywords: ["github", "git", "source-control", "webhooks", "pull-requests"],
    documentation_url: "https://github.com/k9o-community/k9o-github/docs/",
    // app_icon_url, banner_url and preview_urls are not declared: the validator requires an https:// URL and the
    // `/brand/extensions/github/...` paths are not one. Declare them with the real asset host once it exists.
  },
};
