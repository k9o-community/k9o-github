# GitHub API reference

Every route, table, event and error of GitHub that the repository serves. For orientation, see the [README](README.md).

The packaged function serves the webhook ingress `/github`, the Console route `GET /sync/status` and eight operator routes that each make one GitHub call. The base URL of the routes is `<gateway-url>/@<project-slug>/extensions/github/api`. The placeholders are in the [README](README.md#8-placeholders).

## Contents

1. [Functions](#1-functions)
2. [Routes and webhooks](#2-routes-and-webhooks)
3. [Tables](#3-tables)
4. [Schedules](#4-schedules)
5. [Settings](#5-settings)
6. [Events the extension writes](#6-events-the-extension-writes)
7. [Errors](#7-errors)

## 1. Functions

### `host`

One sandbox function (Bun runtime, `function/main.ts`) that serves every route and webhook below. It holds no state between deliveries and builds its tables client from each dispatch.

| | |
|---|---|
| Called by | the gateway, for GitHub deliveries and operator calls |
| Needs | the role each route lists in section 2; it acts in the project that owns the install |
| Idempotent | per route; see section 2 |
| Limits | an operator request body is at most 1 MiB |

**Input**: the HTTP request of the route. **Output**: the answer of the route. **Errors**: section 7.

## 2. Routes and webhooks

### `POST /github` (webhook ingress)

Handle method: `webhooks.receive`

Records one GitHub delivery. The manifest declares the ingress path `/github`, signature scheme `github-hmac-sha256`, header `X-Hub-Signature-256` and secret reference `kibo://webhook-secrets/github`. The URL GitHub posts to is the gateway's address for that path (`<webhook-url>`).

| | |
|---|---|
| Called by | GitHub, through the gateway |
| Needs | a valid HMAC-SHA256 signature of the raw body, checked by the gateway |
| Idempotent | yes (key: `sha256:<hex>` of the raw body; no expiry) |
| Limits | none in the extension |

**Input**: a GitHub webhook JSON object. Headers read: `X-GitHub-Event` (the event name; unsigned) and `X-GitHub-Delivery` (trace only; unsigned, never a key). A body that is not a JSON object is acknowledged and ignored.

**Output**: the function returns one of these objects. A delivery whose `X-GitHub-Event` type is not in the install's `enabled_event_types` setting is acknowledged with `status` `dropped`: nothing is written except an integer count in `github_dropped_counts`. When the setting cannot be read, the function throws before writing anything and the gateway retries.

| Field | Type | Notes |
|---|---|---|
| `status` | string | `applied`, `duplicate`, `dropped` or `ignored`. |
| `event_id` | string | `applied`, `duplicate`: `sha256:<hex>` of the body. |
| `event_type` | string | `applied`: the stored event type. `dropped`: the event type, or `other` for a name that is not one of the eight. |
| `tables_written` | array of string | `applied`: table names written. |
| `reason` | string | `ignored`: `body is not a JSON object`. |

The gateway turns this object into the HTTP answer to GitHub. `openapi.yaml` describes that answer as `{ event_id, processed }`.

**Errors**: a failed write throws; the gateway retries the delivery. The ledger row is written last, so a retry re-applies the idempotent upserts and then writes the ledger.

### `GET /sync/status` (Console)

Handle method: `sync.status`

Counts the rows the extension holds, for the Console page. It reads only the extension's own tables, makes no GitHub call and returns no row content.

| | |
|---|---|
| Called by | the Console page, as the operator |
| Needs | an operator token with role `PROJECT_VIEWER` or above (manifest `external_endpoints`) |
| Idempotent | yes (read only) |
| Limits | each count reads at most 1000 rows |

**Input**: query parameter `installation_id`, required, not blank, at most 200 characters. It is echoed back and selects nothing: the tables hold one project's data.

**Output** (`200`):

| Field | Type | Notes |
|---|---|---|
| `installation_id` | string | The value sent. |
| `per_resource` | array | One entry each for `events`, `repositories`, `pull_requests`, `issues`, `releases`. |
| `per_resource[].resource_type` | string | One of the five names above. |
| `per_resource[].events_consumed` | integer | Rows counted, at most `count_cap`. |
| `per_resource[].last_event_at` | integer | Newest `received_at` (events) or `last_event_at`, epoch seconds. Absent when there are no rows. |
| `count_cap` | integer | `1000`. |
| `approximate` | boolean | True when any count reached the cap, so it means that many or more. |
| `dropped_by_flag` | integer | Total of the counts in `github_dropped_counts`: deliveries acknowledged and dropped because their event type is not enabled. `0` when none. |

A project that has received nothing gets `200` with every count `0`, never `404`. No backfill field is sent: nothing here runs a backfill.

**Errors**: `400` `invalid_request` when `installation_id` is missing, blank or longer than 200 characters.

### The GitHub routes

Eight routes, each one GitHub call through `credentials.send` on the `github-api` role. A field that is not listed is ignored. Every answer field that GitHub does not return, or returns in an unexpected form, is `null`. `owner` and `repo` path segments are encoded. `GET /repos` reads exactly one page.

Order of checks, each refusing before any GitHub call: operator and role (`401`, `403`); the install settings (`503` `settings_unavailable`); `workflow_dispatch_enabled` for the dispatch route (`403` `K9O_FEATURE_DISABLED`); the request (`400`); the per-minute counter (`429` `K9O_RATE_LIMITED`, or `503` `rate_counter_unavailable` when it cannot be read or written).

After each GitHub call the extension emits an event carrying the route name, the status class and the owner and repository names, never content. A failed emit never changes the answer.

### `POST /pulls`

Handle method: `pulls.create`

Create a pull request.

| | |
|---|---|
| Called by | operator |
| Needs | an operator token with role `PROJECT_ADMIN` (the handler checks `PROJECT_ADMIN`, `ORG_ADMIN` or `ORG_OWNER` again); acts in the project that owns the install |
| Idempotent | no; one GitHub call each, nothing is retried |
| Limits | `outbound_api_rate_limit_per_minute` calls a minute (default 60); 1 MiB body |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `owner` | string | yes | none | `^[A-Za-z0-9._-]{1,100}$` |
| `repo` | string | yes | none | `^[A-Za-z0-9._-]{1,100}$` |
| `title` | string | yes | none | 1 to 256 characters |
| `head` | string | yes | none | up to 255 characters |
| `base` | string | yes | none | up to 255 characters |
| `body` | string | no | none | up to 65536 characters |
| `draft` | boolean | no | none |  |

**Output** (`201`)

| Field | Type | Notes |
|---|---|---|
| `id` | integer | |
| `number` | integer | |
| `state` | string | |
| `html_url` | string | |
| `created_at` | string | |

**Errors**: `400` `INVALID_REQUEST`, `401` `OPERATOR_REQUIRED`, `403` `FORBIDDEN`, `404` `GITHUB_REPOSITORY_NOT_FOUND`, `409` `K9O_STATE_CONFLICT` (reason `credential_not_bound`), `410` `GITHUB_INSTALLATION_SUSPENDED`, `413` `REQUEST_TOO_LARGE`, `429` `K9O_RATE_LIMITED`, `502` `K9O_UPSTREAM_UNAVAILABLE`, `503` `GITHUB_API_RATE_LIMITED`, `settings_unavailable`, `rate_counter_unavailable`; meanings in section 7.

**Example**: `snippets/illustrative/create-pull-request.ts`

**Example, curl**: `snippets/illustrative/create-pull-request.sh`

### `POST /pulls/:number/merge`

Handle method: `pulls.merge`

Merge a pull request.

| | |
|---|---|
| Called by | operator |
| Needs | an operator token with role `PROJECT_ADMIN` (the handler checks `PROJECT_ADMIN`, `ORG_ADMIN` or `ORG_OWNER` again); acts in the project that owns the install |
| Idempotent | no; one GitHub call each, nothing is retried |
| Limits | `outbound_api_rate_limit_per_minute` calls a minute (default 60); 1 MiB body |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `number` | integer | yes | none | path; positive whole number |
| `owner` | string | yes | none | as above |
| `repo` | string | yes | none | as above |
| `merge_method` | string | no | none | `merge`, `squash` or `rebase` |
| `commit_title` | string | no | none | up to 256 characters |
| `commit_message` | string | no | none | up to 65536 characters |

**Output** (`200`)

| Field | Type | Notes |
|---|---|---|
| `merged` | boolean | |
| `sha` | string | |

**Errors**: `400` `INVALID_REQUEST`, `401` `OPERATOR_REQUIRED`, `403` `FORBIDDEN`, `404` `GITHUB_REPOSITORY_NOT_FOUND`, `409` `K9O_STATE_CONFLICT` (reason `credential_not_bound`), `410` `GITHUB_INSTALLATION_SUSPENDED`, `413` `REQUEST_TOO_LARGE`, `429` `K9O_RATE_LIMITED`, `502` `K9O_UPSTREAM_UNAVAILABLE`, `503` `GITHUB_API_RATE_LIMITED`, `settings_unavailable`, `rate_counter_unavailable`; meanings in section 7.

### `POST /issues`

Handle method: `issues.create`

Create an issue.

| | |
|---|---|
| Called by | operator |
| Needs | an operator token with role `PROJECT_ADMIN` (the handler checks `PROJECT_ADMIN`, `ORG_ADMIN` or `ORG_OWNER` again); acts in the project that owns the install |
| Idempotent | no; one GitHub call each, nothing is retried |
| Limits | `outbound_api_rate_limit_per_minute` calls a minute (default 60); 1 MiB body |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `owner` | string | yes | none | as above |
| `repo` | string | yes | none | as above |
| `title` | string | yes | none | 1 to 256 characters |
| `body` | string | no | none | up to 65536 characters |
| `labels` | array of string | no | none | at most 20 entries, each up to 50 characters |

**Output** (`201`)

| Field | Type | Notes |
|---|---|---|
| `id` | integer | |
| `number` | integer | |
| `state` | string | |
| `html_url` | string | |
| `created_at` | string | |

**Errors**: `400` `INVALID_REQUEST`, `401` `OPERATOR_REQUIRED`, `403` `FORBIDDEN`, `404` `GITHUB_REPOSITORY_NOT_FOUND`, `409` `K9O_STATE_CONFLICT` (reason `credential_not_bound`), `410` `GITHUB_INSTALLATION_SUSPENDED`, `413` `REQUEST_TOO_LARGE`, `429` `K9O_RATE_LIMITED`, `502` `K9O_UPSTREAM_UNAVAILABLE`, `503` `GITHUB_API_RATE_LIMITED`, `settings_unavailable`, `rate_counter_unavailable`; meanings in section 7.

**Example**: `snippets/illustrative/quick-start.ts`

**Example, curl**: `snippets/illustrative/quick-start.sh`

### `POST /issues/:number/comments`

Handle method: `issues.comment`

Comment on an issue or pull request.

| | |
|---|---|
| Called by | operator |
| Needs | an operator token with role `PROJECT_ADMIN` (the handler checks `PROJECT_ADMIN`, `ORG_ADMIN` or `ORG_OWNER` again); acts in the project that owns the install |
| Idempotent | no; one GitHub call each, nothing is retried |
| Limits | `outbound_api_rate_limit_per_minute` calls a minute (default 60); 1 MiB body |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `number` | integer | yes | none | path; positive whole number |
| `owner` | string | yes | none | as above |
| `repo` | string | yes | none | as above |
| `body` | string | yes | none | up to 65536 characters |

**Output** (`201`)

| Field | Type | Notes |
|---|---|---|
| `id` | integer | |
| `html_url` | string | |
| `created_at` | string | |

**Errors**: `400` `INVALID_REQUEST`, `401` `OPERATOR_REQUIRED`, `403` `FORBIDDEN`, `404` `GITHUB_REPOSITORY_NOT_FOUND`, `409` `K9O_STATE_CONFLICT` (reason `credential_not_bound`), `410` `GITHUB_INSTALLATION_SUSPENDED`, `413` `REQUEST_TOO_LARGE`, `429` `K9O_RATE_LIMITED`, `502` `K9O_UPSTREAM_UNAVAILABLE`, `503` `GITHUB_API_RATE_LIMITED`, `settings_unavailable`, `rate_counter_unavailable`; meanings in section 7.

### `POST /issues/:number/close`

Handle method: `issues.close`

Close an issue.

| | |
|---|---|
| Called by | operator |
| Needs | an operator token with role `PROJECT_ADMIN` (the handler checks `PROJECT_ADMIN`, `ORG_ADMIN` or `ORG_OWNER` again); acts in the project that owns the install |
| Idempotent | no; one GitHub call each, nothing is retried |
| Limits | `outbound_api_rate_limit_per_minute` calls a minute (default 60); 1 MiB body |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `number` | integer | yes | none | path; positive whole number |
| `owner` | string | yes | none | as above |
| `repo` | string | yes | none | as above |
| `reason` | string | no | none | `completed` or `not_planned` |

**Output** (`200`)

| Field | Type | Notes |
|---|---|---|
| `id` | integer | |
| `number` | integer | |
| `state` | string | |
| `html_url` | string | |
| `closed_at` | string | |

**Errors**: `400` `INVALID_REQUEST`, `401` `OPERATOR_REQUIRED`, `403` `FORBIDDEN`, `404` `GITHUB_REPOSITORY_NOT_FOUND`, `409` `K9O_STATE_CONFLICT` (reason `credential_not_bound`), `410` `GITHUB_INSTALLATION_SUSPENDED`, `413` `REQUEST_TOO_LARGE`, `429` `K9O_RATE_LIMITED`, `502` `K9O_UPSTREAM_UNAVAILABLE`, `503` `GITHUB_API_RATE_LIMITED`, `settings_unavailable`, `rate_counter_unavailable`; meanings in section 7.

### `POST /releases`

Handle method: `releases.create`

Create a release.

| | |
|---|---|
| Called by | operator |
| Needs | an operator token with role `PROJECT_ADMIN` (the handler checks `PROJECT_ADMIN`, `ORG_ADMIN` or `ORG_OWNER` again); acts in the project that owns the install |
| Idempotent | no; one GitHub call each, nothing is retried |
| Limits | `outbound_api_rate_limit_per_minute` calls a minute (default 60); 1 MiB body |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `owner` | string | yes | none | as above |
| `repo` | string | yes | none | as above |
| `tag_name` | string | yes | none | the release tag |
| `name` | string | no | none | up to 256 characters |
| `body` | string | no | none | up to 125000 characters |
| `target_commitish` | string | no | none | branch or commit the tag is made from |
| `draft` | boolean | no | none |  |
| `prerelease` | boolean | no | none |  |

**Output** (`201`)

| Field | Type | Notes |
|---|---|---|
| `id` | integer | |
| `draft` | boolean | |
| `prerelease` | boolean | |
| `html_url` | string | |
| `created_at` | string | |
| `published_at` | string | |

**Errors**: `400` `INVALID_REQUEST`, `401` `OPERATOR_REQUIRED`, `403` `FORBIDDEN`, `404` `GITHUB_REPOSITORY_NOT_FOUND`, `409` `K9O_STATE_CONFLICT` (reason `credential_not_bound`), `410` `GITHUB_INSTALLATION_SUSPENDED`, `413` `REQUEST_TOO_LARGE`, `429` `K9O_RATE_LIMITED`, `502` `K9O_UPSTREAM_UNAVAILABLE`, `503` `GITHUB_API_RATE_LIMITED`, `settings_unavailable`, `rate_counter_unavailable`; meanings in section 7.

### `POST /actions/dispatch`

Handle method: `actions.dispatch`

Start a GitHub Actions workflow run. Needs **Workflow dispatch** on.

| | |
|---|---|
| Called by | operator |
| Needs | an operator token with role `PROJECT_ADMIN` (the handler checks `PROJECT_ADMIN`, `ORG_ADMIN` or `ORG_OWNER` again); acts in the project that owns the install |
| Idempotent | no; one GitHub call each, nothing is retried |
| Limits | `outbound_api_rate_limit_per_minute` calls a minute (default 60); 1 MiB body |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `owner` | string | yes | none | as above |
| `repo` | string | yes | none | as above |
| `workflow` | string | yes | none | workflow file name or id |
| `ref` | string | yes | none | branch or tag to run on |
| `inputs` | object of string | no | none | at most 10 entries; values up to 1024 characters |

**Output** (`200`)

| Field | Type | Notes |
|---|---|---|
| `dispatched` | boolean | |

**Errors**: `400` `INVALID_REQUEST`, `401` `OPERATOR_REQUIRED`, `403` `FORBIDDEN`, `404` `GITHUB_REPOSITORY_NOT_FOUND`, `409` `K9O_STATE_CONFLICT` (reason `credential_not_bound`), `410` `GITHUB_INSTALLATION_SUSPENDED`, `413` `REQUEST_TOO_LARGE`, `429` `K9O_RATE_LIMITED`, `502` `K9O_UPSTREAM_UNAVAILABLE`, `503` `GITHUB_API_RATE_LIMITED`, `settings_unavailable`, `rate_counter_unavailable`; meanings in section 7. Also `403` `K9O_FEATURE_DISABLED`.

### `GET /repos`

Handle method: `repos.list`

List one page of an owner's repositories.

| | |
|---|---|
| Called by | operator |
| Needs | an operator token with role `PROJECT_ADMIN` (the handler checks `PROJECT_ADMIN`, `ORG_ADMIN` or `ORG_OWNER` again); acts in the project that owns the install |
| Idempotent | no; one GitHub call each, nothing is retried |
| Limits | `outbound_api_rate_limit_per_minute` calls a minute (default 60); 1 MiB body |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `owner` | string | yes | none | query; as above |
| `per_page` | integer | no | none | query; 1 to 100, default 30 |
| `page` | integer | no | none | query; default 1 |

**Output** (`200`)

| Field | Type | Notes |
|---|---|---|
| `repositories` | array of { id, full_name, private, html_url } | |
| `page` | integer | |
| `per_page` | integer | |
| `has_more` | boolean | |

**Errors**: `400` `INVALID_REQUEST`, `401` `OPERATOR_REQUIRED`, `403` `FORBIDDEN`, `404` `GITHUB_REPOSITORY_NOT_FOUND`, `409` `K9O_STATE_CONFLICT` (reason `credential_not_bound`), `410` `GITHUB_INSTALLATION_SUSPENDED`, `413` `REQUEST_TOO_LARGE`, `429` `K9O_RATE_LIMITED`, `502` `K9O_UPSTREAM_UNAVAILABLE`, `503` `GITHUB_API_RATE_LIMITED`, `settings_unavailable`, `rate_counter_unavailable`; meanings in section 7.

## 3. Tables

All in the extension's schema of your project. The extension's function writes every table; operators of the project read them. No table has a retention period. The extension reads at most 1000 rows per count. Created by migration `20260516000001_init`; `20261125120000_outbound_counters` adds `github_rate_counters` and `github_dropped_counts`; `20261116233000_personal_data_rulings` drops `github_sync_state` (no packaged code creates a row) and the columns that held a GitHub login of a person (`sender_login`, `owner_login`, `author_login`) with the index on the pull request author.

### `github_events`

The ledger. Primary key `delivery_id`. Indexes: `(repository_id, received_at DESC)`, `(event_type, received_at DESC)`. No retention.

| Column | Type | Null | Default | Meaning |
|---|---|---|---|---|
| `delivery_id` | text | no | | `sha256:<hex>` of the signed body, not GitHub's delivery GUID. |
| `event_type` | text | no | | One of the ten known names or `unknown`. |
| `action` | text | no | empty | `action` from the body. |
| `repository_id` | bigint | no | 0 | Numeric repository id. |
| `payload` | jsonb | no | | `{ event_type, action, repository_id, number_or_id }`: ids and names only. |
| `received_at` | timestamptz | no | now | Time of processing. |

### `github_repositories`

Primary key `repository_id` (stable across renames). Index on `lower(full_name)`.

| Column | Type | Null | Default | Meaning |
|---|---|---|---|---|
| `repository_id` | bigint | no | | GitHub id. |
| `full_name`, `owner_type` | text | no | | `owner/name`, `User` or `Organization`. No owner login column. |
| `is_private` | boolean | no | false | |
| `default_branch` | text | no | `main` | |
| `description`, `html_url` | text | no | empty / | |
| `pushed_at_seconds` | bigint | no | 0 | Epoch seconds of `pushed_at`. |
| `last_event_at` | timestamptz | no | now | |

### `github_pull_requests`

Primary key `(repository_id, pr_number)`. Index: `(repository_id, state)`. Columns: `repository_id` bigint, `pr_number` integer, `global_id` bigint, `state` text (`open` or `closed`), `merged` boolean, `title`, `head_ref`, `base_ref`, `html_url` text, `created_at_seconds` and `updated_at_seconds` bigint, `last_event_at` timestamptz. All not null.

### `github_issues`

Primary key `(repository_id, issue_number)`. Index `(repository_id, state)`. Columns: `repository_id` bigint, `issue_number` integer, `global_id` bigint, `state`, `title`, `html_url` text, `labels` jsonb (array of label names, default `[]`), `created_at_seconds`, `updated_at_seconds` bigint, `last_event_at` timestamptz. All not null.

### `github_releases`

Primary key `(repository_id, release_id)`. Index `(repository_id, tag_name)`. Columns: `repository_id`, `release_id` bigint, `tag_name`, `name` (default empty), `html_url` text, `draft` and `prerelease` boolean (default false), `published_at_seconds` bigint (default 0), `last_event_at` timestamptz. All not null.

### `github_rate_counters`

Primary key `minute_bucket`. `minute_bucket` bigint (whole minutes since the epoch), `count` integer (default 0). The row of the minute before the current one is removed after each counted call. No personal data.

### `github_dropped_counts`

Primary key `event_type`. `event_type` text (one of the eight event types, or `other`), `count` integer (default 0). One row per event type, never one per delivery. No personal data.

## 4. Schedules

None.

## 5. Settings

Three install settings, read on every call from the install's own settings. A setting that cannot be read refuses the call; there is no fallback to the default. No request body sets one. A project administrator changes them in the install settings (they are protected settings), and a change applies to the next call.

### `workflow_dispatch_enabled`

Label **Workflow dispatch**. Type boolean. Default `false`. Range `true` or `false`. Read by `POST /actions/dispatch`: while `false` it answers `403` `K9O_FEATURE_DISABLED` and sends nothing.

### `enabled_event_types`

Label **Recorded event types**. Type list of string. Default `push`, `pull_request`, `issues`, `release`. Range: any of `push`, `repository`, `pull_request`, `pull_request_review`, `issues`, `issue_comment`, `release`, `workflow_run`; at most 8 entries. Read by the webhook ingress: a delivery of any other type is acknowledged and counted.

### `outbound_api_rate_limit_per_minute`

Label **GitHub calls per minute**. Type integer. Default `60`. Range 1 to 100000, or `-1` for no limit. Read by every GitHub route: calls over the limit answer `429` `K9O_RATE_LIMITED` and send nothing.

## 6. Events the extension writes

One event is emitted per GitHub call attempt (route name, status class, owner and repository names; no content), best effort. No event is emitted for a delivery. Table writes per delivery of an enabled type:

| Event name (`X-GitHub-Event`) | Rows written |
|---|---|
| `pull_request`, `pull_request_review` | pull request (needs `pull_request` and `repository` objects) |
| `issues`, `issue_comment` | issue (needs `issue` and `repository`; `issue_comment` also `comment`; skipped when `issue.pull_request` exists) |
| `release` | release (needs `release` and `repository`), including a `deleted` action, which updates and does not remove |
| `push`, `repository`, `workflow_run` | ledger, plus the repository row |
| an enabled name whose payload lacks the object the name implies | ledger with `event_type` `unknown`; no entity row, and no repository row |
| a name that is not in `enabled_event_types` | nothing; the count in `github_dropped_counts` for that name goes up by one |

Every other applied delivery with a `repository` object also upserts the repository row. The ledger row is written last.

## 7. Errors

An error from a GitHub route has the form `{ "error": { "code", "message", "context" } }`.

| Status | Code | When |
|---|---|---|
| 400 | `INVALID_REQUEST_BODY`, `INVALID_REQUEST` | A field is missing, too long or not valid. Nothing was sent. |
| 401 | `OPERATOR_REQUIRED` | No signed-in operator. |
| 403 | `FORBIDDEN` | The operator lacks `PROJECT_ADMIN`. |
| 403 | `K9O_FEATURE_DISABLED` | `POST /actions/dispatch` while `workflow_dispatch_enabled` is off or unreadable. |
| 404 | `GITHUB_REPOSITORY_NOT_FOUND` | GitHub answered 404. |
| 409 | `K9O_STATE_CONFLICT`, reason `credential_not_bound` | No GitHub credential is bound to the install. Nothing was sent. |
| 410 | `GITHUB_INSTALLATION_SUSPENDED` | GitHub answered 410. |
| 413 | `REQUEST_TOO_LARGE` | The body is over 1 MiB. |
| 429 | `K9O_RATE_LIMITED` | The install's per-minute limit is reached. Nothing was sent. |
| 502 | `K9O_UPSTREAM_UNAVAILABLE` | GitHub could not be reached or answered with any other error; `context.status` holds the GitHub status. |
| 503 | `GITHUB_API_RATE_LIMITED` | GitHub answered 429, or 403 with `x-ratelimit-remaining: 0`. |
| 503 | `settings_unavailable`, `rate_counter_unavailable` | The install settings or the call counter could not be read or written. Nothing was sent. |

No error carries a `reason` other than `credential_not_bound` on `K9O_STATE_CONFLICT`. A retry succeeds for `429`, `502` and `503` once the cause passes; it does not for `400`, `401`, `403`, `404`, `409`, `410` and `413` until the request, role, setting or credential is corrected.

A signature failure on the webhook is answered by the gateway before the extension runs; its status and body are not set by this extension.
