# GitHub usage guide

For integrators and operators. Each task starts from a project and ends in a result you can check. The routes, tables, settings and errors are in the [API reference](api-reference.md); the placeholders are in the [README](README.md#8-placeholders).

## Contents

1. [Connect the webhook](#1-connect-the-webhook)
2. [Redeliver a delivery](#2-redeliver-a-delivery)
3. [Check what was recorded](#3-check-what-was-recorded)
4. [Make a GitHub call](#4-make-a-github-call)
5. [Change a setting](#5-change-a-setting)
6. [Rotate a credential](#6-rotate-a-credential)
7. [Follow the data from GitHub to your tables](#7-follow-the-data-from-github-to-your-tables)
8. [Stop it and remove its data](#8-stop-it-and-remove-its-data)

## 1. Connect the webhook

**Goal**: have GitHub deliver events to your project, and see GitHub accept the first one.

**Before you start**: the extension is installed in the project, and you know `<webhook-url>`, the gateway address for the ingress path `/github`.

1. In GitHub, add a webhook with the payload URL `<webhook-url>`, content type `application/json` and a secret. Store the same secret in the platform's webhook secret store under `kibo://webhook-secrets/github`.
2. Select the events: `push`, `pull_request`, `pull_request_review`, `issues`, `issue_comment`, `release`, `workflow_run`. In the install settings, list the same types under **Recorded event types** (default: `push`, `pull_request`, `issues`, `release`). A delivery of an unlisted type is acknowledged and counted in `dropped_by_flag`, and nothing is stored.
3. Save the webhook. GitHub sends a `ping` delivery at once.

**Check**: GitHub's webhook page lists the `ping` delivery with a 2xx answer. `ping` is not a recorded type, so `GET /sync/status` shows `dropped_by_flag` raised by 1 and no row is written.

**When it goes wrong**

- GitHub shows a refusal on the delivery: the gateway could not verify the signature. Set the same secret in GitHub and in the secret store.
- `dropped_by_flag` does not move: the delivery did not reach the gateway. Check the payload URL.

**Next**: task 2.

## 2. Redeliver a delivery

**Goal**: write a repository and an issue row without waiting for a new event.

**Before you start**: task 1 is done and `issues` is in **Recorded event types**. The webhook has at least one `issues` delivery in GitHub's list of recent deliveries; open an issue in the repository if it has none.

1. In GitHub, open the webhook, then **Recent Deliveries**, and select an `issues` delivery.
2. Select **Redeliver**. GitHub sends the same body and signature again.

**Check**: see task 3.

**When it goes wrong**

- A wrong secret is refused by the gateway before the extension sees the delivery.
- A delivery whose type is not listed is dropped and counted.
- A listed delivery whose payload does not fit its event name is ledgered as `unknown`.

**Next**: task 3.

## 3. Check what was recorded

**Goal**: confirm a delivery was applied once.

**Before you start**: task 2 redelivered a delivery.

1. Read `github_events`. The `delivery_id` column holds `sha256:<hex>` of the signed body, not GitHub's delivery id. The row carries `event_type`, `action`, `repository_id` and a `payload` of ids only (`event_type`, `action`, `repository_id`, `number_or_id`). No sender login is stored.

`snippets/illustrative/read-recorded.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

// Read the newest ledger rows from the table the extension fills.
const events = await k9o.query<{ event_type: string; action: string; repository_id: number }>(
  "SELECT event_type, action, repository_id FROM github_events ORDER BY received_at DESC LIMIT 10",
);

for (const event of events.data) {
  console.log(`${event.event_type} ${event.action} repository ${event.repository_id}`);
}
```

`snippets/illustrative/read-recorded.sh`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Read the newest ledger rows from the table the extension fills.
curl -X POST "<gateway-url>/@<project-slug>/query" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "sql": "SELECT event_type, action, repository_id FROM github_events ORDER BY received_at DESC LIMIT 10",
  "params": []
}'
```
2. Read the entity table: `github_repositories` by `repository_id`; `github_pull_requests` by `(repository_id, pr_number)`; `github_issues` by `(repository_id, issue_number)`; `github_releases` by `(repository_id, release_id)`.

**Check**: one `github_events` row per distinct body. Sending the same bytes again leaves it unchanged. A `pull_request` or `pull_request_review` writes a pull request row; `issues` and `issue_comment` write an issue row (never for a pull request); `release` writes a release row; every delivery with a `repository` object writes the repository row.

**When it goes wrong**

- An event with the right name but the wrong payload shape is ledgered as `unknown`. 
- A deleted release keeps its row.
- A late delivery overwrites a newer row, because GitHub does not order deliveries.

**Next**: task 4.

## 4. Make a GitHub call

**Goal**: create an issue, open or merge a pull request, create a release, start a workflow run or list repositories from the project.

**Before you start**: a GitHub credential is bound to the install in the Console (role `github-api`), and you act as a project administrator (role `PROJECT_ADMIN`). For a workflow run, **Workflow dispatch** is on.

Each operation is called as `k9o.extensions.get("github").<group>.<verb>(input)`. The group and verb are the operation's `x-k9o-method` in `openapi.yaml` (`pulls.create`, `sync.status`). The input is one object holding each path parameter under its camelCase name as a string (`number` is passed as `String(n)`), the query parameters under `query` and the body fields under `body`, and no other key; the result holds the fields of its success answer. A handle method sends one request to the extension's declared route, with the caller's credential, and the gateway admits operator sessions only.

| Route | Call |
|---|---|
| `POST /pulls` | `github.pulls.create` |
| `POST /pulls/:number/merge` | `github.pulls.merge` |
| `POST /issues` | `github.issues.create` |
| `POST /issues/:number/comments` | `github.issues.comment` |
| `POST /issues/:number/close` | `github.issues.close` |
| `POST /releases` | `github.releases.create` |
| `POST /actions/dispatch` | `github.actions.dispatch` |
| `GET /repos` | `github.repos.list` |
| `GET /sync/status` | `github.sync.status` |

1. Call the operation on the extension's handle, `k9o.extensions.get("github")`, with `owner` and `repo` under `body` (for `repos.list`, `owner` under `query`). The fields are listed in the [API reference](api-reference.md#the-github-routes); a field that is not listed is ignored, including a field named like a setting.

`snippets/illustrative/create-pull-request.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const github = k9o.extensions.get("github");

try {
  // Open a pull request, then merge it.
  const pull = await github.pulls.create({
    body: {
      owner: "<owner>",
      repo: "<repo>",
      title: "Update the readme",
      head: "<head-branch>",
      base: "main",
      body: "Opened through the extension.",
    },
  });
  console.log(`Opened pull request #${pull.number}: ${pull.html_url}`);

  const merge = await github.pulls.merge({
    number: String(pull.number),
    body: {
      owner: "<owner>",
      repo: "<repo>",
      merge_method: "squash",
    },
  });
  console.log(merge.merged ? `Merged as ${merge.sha}` : "Not merged.");
} catch (error) {
  // A refused call, for example credential_not_bound, GITHUB_REPOSITORY_NOT_FOUND or a rate limit, rejects.
  console.log(`GitHub call refused: ${error instanceof Error ? error.message : error}`);
}
```

`snippets/illustrative/create-pull-request.sh`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Open a pull request, then merge it.
curl -X POST "<gateway-url>/@<project-slug>/extensions/github/api/pulls" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "owner": "<owner>",
  "repo": "<repo>",
  "title": "Update the readme",
  "head": "<head-branch>",
  "base": "main",
  "body": "Opened through the extension."
}'

curl -X POST "<gateway-url>/@<project-slug>/extensions/github/api/pulls/<pull-number>/merge" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "owner": "<owner>",
  "repo": "<repo>",
  "merge_method": "squash"
}'
```

2. Read the result: ids, numbers, state, page addresses and times. A refused call rejects with an error that names the reason.

**Check**: the call resolves with the fields listed for its route. Over the per-minute limit the call rejects with `K9O_RATE_LIMITED` and nothing was sent.

**When it goes wrong**

- `409` `K9O_STATE_CONFLICT` with reason `credential_not_bound`: no credential is bound.
- `403` `K9O_FEATURE_DISABLED`: dispatch is off.
- `404` `GITHUB_REPOSITORY_NOT_FOUND`, `410` `GITHUB_INSTALLATION_SUSPENDED`, `503` `GITHUB_API_RATE_LIMITED` (GitHub's own limit) and `502` `K9O_UPSTREAM_UNAVAILABLE` (any other GitHub failure; the answer names the GitHub status only). Nothing is retried.

**Next**: task 5.

## 5. Change a setting

**Goal**: change which events are recorded, allow workflow dispatch, or change the call limit.

**Before you start**: you are a project administrator.

1. Open the install settings of the extension in the Console.
2. Change **Recorded event types**, **Workflow dispatch** or **GitHub calls per minute**. The ranges are in the [README](README.md#4-install-and-configure).
3. Save. The next call reads the new value.
4. When you add an event type, also select it in the GitHub webhook.

**Check**: a delivery of the new type writes a row; a dispatch no longer answers `403`.

**When it goes wrong**

- A value outside its range is refused when you save.
- Deliveries dropped before the change stay unrecorded.

**Next**: task 6.

## 6. Rotate a credential

**Goal**: replace the GitHub credential or the webhook secret without losing events.

**Before you start**: you are a project administrator and can edit the GitHub webhook.

1. To replace the GitHub credential, bind a new one to the install in the Console through GitHub's sign-in (scopes `repo` and `read:org`). The platform adds the new credential to the next call.
2. To replace the webhook secret, store the new secret under `kibo://webhook-secrets/github`, then set the same value on the GitHub webhook.

**Check**: `GET /repos?owner=<owner>` answers `200`. A new delivery shows a 2xx answer in GitHub's webhook page.

**When it goes wrong**

- Between the two changes of the secret, GitHub's deliveries are refused by the gateway. GitHub lets you redeliver them from the webhook page.
- `409` `credential_not_bound` after unbinding: bind a credential again.

**Next**: task 7.

## 7. Follow the data from GitHub to your tables

**Goal**: know what arrives, where it is stored and what leaves.

1. GitHub posts a delivery to `<webhook-url>`. The gateway verifies the signature and passes the body to the extension.
2. The extension writes the entity row (repository, pull request, issue or release) and, last, one ledger row in `github_events` keyed by the hash of the body. A repeat of the same bytes changes nothing.
3. A delivery of an unlisted type changes only the count in `github_dropped_counts`.
4. Nothing leaves on this path. Outbound, only an operator call (task 4) sends a request to GitHub, through the platform's credential egress.

**Check**: read `github_events`, then the entity table named in task 3. Counts per table are in `GET /sync/status`.

**When it goes wrong**: see task 3.

**Next**: task 8.

## 8. Stop it and remove its data

**Goal**: stop recording and delete what was recorded.

1. Delete or disable the webhook in GitHub. Deliveries stop.
2. Unbind the GitHub credential in the Console. Every operator route then answers `409` `credential_not_bound`.
3. Delete the rows you do not want kept from the seven tables ([API reference](api-reference.md#3-tables)). The extension never deletes rows itself.

**Check**: `GET /sync/status` shows the counts you expect.

**When it goes wrong**: a delivery that GitHub still sends is recorded again. Check that the webhook is gone.

## More operations

| Operation | Route | Platform SDK | curl |
|---|---|---|---|
| `sync.status` | `GET /sync/status` | [SDK](snippets/illustrative/sync-status.ts) | [curl](snippets/illustrative/sync-status.sh) |
| `issues.comment` | `POST /issues/{number}/comments` | [SDK](snippets/illustrative/issues-comment.ts) | [curl](snippets/illustrative/issues-comment.sh) |
| `issues.close` | `POST /issues/{number}/close` | [SDK](snippets/illustrative/issues-close.ts) | [curl](snippets/illustrative/issues-close.sh) |
| `releases.create` | `POST /releases` | [SDK](snippets/illustrative/releases-create.ts) | [curl](snippets/illustrative/releases-create.sh) |
| `actions.dispatch` | `POST /actions/dispatch` | [SDK](snippets/illustrative/actions-dispatch.ts) | [curl](snippets/illustrative/actions-dispatch.sh) |
