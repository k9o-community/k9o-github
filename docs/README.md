# GitHub

GitHub records repositories, issues, pull requests and releases from GitHub webhook deliveries in your project's own tables, and gives project administrators eight GitHub calls: create and merge pull requests, create, comment on and close issues, create releases, start a workflow run and list repositories. It connects to GitHub (github.com). It holds no GitHub credential: the platform stores the one you bind to the install and adds it to each call.

## Contents

1. [Quick start](#1-quick-start)
2. [What it does and does not do](#2-what-it-does-and-does-not-do)
3. [Requirements](#3-requirements)
4. [Install and configure](#4-install-and-configure)
5. [Troubleshooting](#5-troubleshooting)
6. [What it stores and where it sends data](#6-what-it-stores-and-where-it-sends-data)
7. [Limits](#7-limits)
8. [Placeholders](#8-placeholders)
9. [Where to go next](#9-where-to-go-next)

## 1. Quick start

1. Install the extension in your project and bind a GitHub credential to it ([section 4](#4-install-and-configure)).
2. Add a GitHub webhook that posts JSON to `<webhook-url>` with a signing secret, and store the same secret in the platform's webhook secret store under `kibo://webhook-secrets/github`.
3. Choose the event types to record in **Recorded event types** (default: `push`, `pull_request`, `issues`, `release`).
4. Install the client: `npm install @k9o/core`.

Call GitHub through the extension's handle. This example creates an issue and lists the owner's repositories, and prints the refusal when a call is refused.

`snippets/illustrative/quick-start.ts`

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
  // Create an issue, then list the repositories of the same owner.
  const issue = await github.issues.create({
    body: {
      owner: "<owner>",
      repo: "<repo>",
      title: "Test issue",
      body: "Created through the extension.",
      labels: ["bug"],
    },
  });
  console.log(`Created issue #${issue.number} (${issue.state}): ${issue.html_url}`);

  const page = await github.repos.list({ query: { owner: "<owner>", per_page: 10 } });
  for (const repository of page.repositories) {
    console.log(`${repository.full_name} ${repository.private ? "private" : "public"}`);
  }
  if (page.has_more) console.log(`More repositories on page ${page.page + 1}.`);
} catch (error) {
  // A refused call, for example credential_not_bound or a rate limit, rejects. Nothing was sent to GitHub.
  console.log(`GitHub call refused: ${error instanceof Error ? error.message : error}`);
}
```

`snippets/illustrative/quick-start.sh`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Create an issue, then list the repositories of the same owner.
curl -X POST "<gateway-url>/@<project-slug>/extensions/github/api/issues" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "owner": "<owner>",
  "repo": "<repo>",
  "title": "Test issue",
  "body": "Created through the extension.",
  "labels": [
    "bug"
  ]
}'

curl -X GET "<gateway-url>/@<project-slug>/extensions/github/api/repos?owner=<owner>&per_page=10" \
  -H "Authorization: Bearer <operator-token>"
```

The [usage guide](usage-guide.md#4-make-a-github-call) makes the other GitHub calls and shows the refusals. More files are in [snippets/](snippets/).

## 2. What it does and does not do

It does:

- Accept a GitHub webhook delivery at the declared ingress path `/github`, after the platform gateway has verified its `X-Hub-Signature-256` HMAC-SHA256 signature.
- Upsert the repository, pull request, issue or release the delivery describes, and write one ledger row per distinct signed body. A byte-identical redelivery has no second effect.
- Record only the event types listed in the **Recorded event types** setting. A delivery of any other type is acknowledged and counted, and nothing is stored for it.
- Keep no GitHub login: the sender, owner and author of a delivery are not stored, because GitHub returns no email for them.
- Make one GitHub call per operator route (`POST /pulls`, `POST /pulls/:number/merge`, `POST /issues`, `POST /issues/:number/comments`, `POST /issues/:number/close`, `POST /releases`, `POST /actions/dispatch`, `GET /repos`) through the platform's credential egress on the `github-api` role. The request is built only from the fields the route lists, and the answer carries ids, numbers, state, page addresses and times only.
- Refuse a call without sending it when the credential is not bound, when a setting cannot be read, when the per-minute limit is reached, or, for the dispatch route, when **Workflow dispatch** is off.

It does not:

- Verify signatures. The gateway does; the extension holds no signing secret.
- Hold, store or see a GitHub credential. It builds no credential header; the platform adds the credential.
- Retry a GitHub call, follow GitHub's pages, or return a GitHub body: a list route reads exactly one page, and an answer is a closed set of fields.
- Store payload bodies or comment text. The ledger keeps ids and event names only.
- Delete a stored release when GitHub deletes it, or order deliveries. GitHub does not order them, and the last write to a row wins.
- Materialise `push` or `workflow_run`. They are ledgered; a delivery that carries a repository object also upserts that repository row.
- Record `ping`, `check_run` or `star`. They cannot be selected in **Recorded event types**, so each is acknowledged and counted in `dropped_by_flag` under `other`.
- Work with GitHub Enterprise Server. It connects to github.com only.

## 3. Requirements

- A GitHub webhook (repository, organization or app) that sends JSON (`application/json`) to `<webhook-url>`, with a signing secret you set on the GitHub side.
- The platform's webhook secret store holds that secret under the reference `kibo://webhook-secrets/github`, which the manifest declares. The extension never reads it.
- Permission for the extension to create, read and write its own tables, and to subscribe to webhooks.
- For the operator routes: a GitHub credential bound to the install in the Console (role `github-api`, issuer `github`, signed in through GitHub with the scopes `repo` and `read:org`). Until one is bound, every operator route answers `409` `K9O_STATE_CONFLICT` with reason `credential_not_bound` and sends nothing.
- An operator token with the role `PROJECT_ADMIN` for the eight GitHub routes, and `PROJECT_VIEWER` or above for `GET /sync/status`.
- `@k9o/core`, the client the Quick start example imports and the usage guide uses for the table read.

## 4. Install and configure

Three install settings, read on every call from the install's own settings. A request body can never set one, and a setting that cannot be read refuses the call. A project administrator changes them in the install settings; a change applies to the next call.

| Setting | Type | Default | Range | Effect |
|---|---|---|---|---|
| Workflow dispatch (`workflow_dispatch_enabled`) | on or off | off | on, off | While off, `POST /actions/dispatch` answers `403` `K9O_FEATURE_DISABLED` and sends nothing. |
| Recorded event types (`enabled_event_types`) | list | `push`, `pull_request`, `issues`, `release` | any of `push`, `repository`, `pull_request`, `pull_request_review`, `issues`, `issue_comment`, `release`, `workflow_run`; at most 8 | Only these types are recorded. Others are acknowledged and counted in `dropped_by_flag`. `repository`, `pull_request_review`, `issue_comment` and `workflow_run` are recorded only when listed. |
| GitHub calls per minute (`outbound_api_rate_limit_per_minute`) | whole number | 60 | 1 to 100000, or -1 | Calls over the limit in one minute answer `429` `K9O_RATE_LIMITED` and send nothing. -1 turns the limit off. A counter that cannot be read or written refuses the call. |

Bind the GitHub credential in the Console. Create the GitHub webhook with the content type `application/json`, send it the events you want recorded (and list the same types in **Recorded event types**), and set its secret to the one stored under `kibo://webhook-secrets/github`.

## 5. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| Delivery refused before the extension | The gateway could not verify the signature: wrong secret or altered body. | Set the same secret on the GitHub webhook and in the secret store. |
| `409` `K9O_STATE_CONFLICT`, reason `credential_not_bound` | No GitHub credential is bound to the install. | Bind one in the Console. Nothing was sent. |
| `403` `K9O_FEATURE_DISABLED` on a dispatch | **Workflow dispatch** is off, or the settings could not be read. | Turn it on in the install settings. |
| `429` `K9O_RATE_LIMITED` | The per-minute limit is reached. | Wait a minute, or raise **GitHub calls per minute**. |
| `503` `GITHUB_API_RATE_LIMITED` | GitHub's own limit answered the call. | Wait, then call again. Nothing is retried. |
| `dropped_by_flag` rises and no row appears | The event type is not in **Recorded event types**. | List the type. Deliveries already dropped are not recorded later. |
| A ledger row with `event_type` `unknown` | `X-GitHub-Event` is not one of the ten known names, or the payload lacks the object the event name implies. | Check the event the webhook sends. Nothing else was written. |
| No issue row for an issue event | The payload carries a `pull_request` key, so it is a pull request. | Read `github_pull_requests`. |

## 6. What it stores and where it sends data

**Stores**, in seven tables of your project: `github_events` (ids and event names), `github_repositories`, `github_pull_requests`, `github_issues` (title, label names) and `github_releases`, plus two counters: `github_rate_counters` (calls made in a minute) and `github_dropped_counts` (one integer per event type that was dropped). No payload body, comment text, commit message, email address or GitHub login of a person. The ledger and entity rows have no retention: they stay until you delete them.

**Sends**: the body of an operator route's call, to GitHub only (`api.github.com`, which you allow-list if your deployment restricts outbound traffic), through the platform's credential egress. Nothing else leaves the function.

## 7. Limits

| Limit | Value |
|---|---|
| Ledger retention | none; rows stay until you delete them |
| Delivery order | not guaranteed; last write wins |
| Body size | an operator request is at most 1 MiB; a webhook delivery is limited by the gateway |
| GitHub calls | one per route; at most `outbound_api_rate_limit_per_minute` per minute (default 60) |
| Dispatch inputs | at most 10, string values of at most 1024 characters |
| Repository list | one page of at most 100 per call |
| `GET /sync/status` | each count reads at most 1000 rows |

## 8. Placeholders

| Placeholder | Meaning | Where to find it |
|---|---|---|
| `<gateway-url>` | The project's gateway address. | Given by the platform for your project. |
| `<org-slug>`, `<project-slug>` | The slugs of your organization and project. | Given by the platform for your project. |
| `K9O_API_KEY` | An API key of your project, read from the environment variable of that name. | Given by the platform for your project. |
| `<webhook-url>` | The URL GitHub posts to: the gateway's address for the ingress path `/github`. | Given by the platform for your project. |
| `<owner>`, `<repo>` | A GitHub owner and repository name. | GitHub. |
| `<head-branch>` | The branch a pull request is opened from. | GitHub. |
| `<pull-number>` | The number of a pull request. | The `number` the create call returned. |
| `<operator-token>` | The token of a project operator, sent as `Authorization: Bearer <operator-token>`. | Given by the platform for your project. |

## 9. Where to go next

- [Usage guide](usage-guide.md): connect the webhook, check what was recorded, make a GitHub call, change a setting, rotate the credential, remove the data.
- [API reference](api-reference.md): the routes, tables, settings, events and errors.
- [Snippets](snippets/): the code files the pages quote.
