/**
 * k9o-github — event materialisation pipeline.
 *
 * Takes a verified NormalisedEvent and persists it to:
 *   1. github_events — event ledger (ids and event names only, see ledgerPayload; `delivery_id` column holds the signed-body hash `eventId`, not the X-GitHub-Delivery GUID)
 *   2. github_repositories — upsert on repository_id (stable numeric key)
 *   3. github_pull_requests — upsert on (repository_id, pr_number)
 *   4. github_issues — upsert on (repository_id, issue_number)
 *        issue-is-actually-a-PR quirk handled upstream in extractIssueRow
 *   5. github_releases — upsert on (repository_id, release_id)
 *   6. github_sync_state — cursor advance: last_delivery_id + last_event_received
 *
 * Idempotent on the signed body: if the ledger already holds `event.eventId`
 * (`sha256:<hex>` of the signed raw body), the whole delivery is a no-op, so a
 * byte-identical replay (GitHub has no signed timestamp) has one effect. The
 * unsigned X-GitHub-Delivery header is never a key.
 *
 * Soft-delete on `deleted` / `closed` events is handled by updating state
 * columns (state="closed"; soft_deleted=true on releases) rather than SQL DELETE.
 */

import type { ExtensionClient } from "@k9o/extension-runtime";
import { ledgerPayload } from "./ingest.ts";
import {
  extractRepositoryRow,
  extractPullRequestRow,
  extractIssueRow,
  extractReleaseRow,
  type NormalisedEvent,
} from "./webhook.ts";

export async function materialiseEvent(
  event: NormalisedEvent,
  k9o: ExtensionClient,
): Promise<void> {
  // 0. Replay guard: a body already in the ledger has already had its effect.
  const { rows: seen } = await k9o.tables.query(
    "github_events",
    { delivery_id: event.eventId },
    { limit: 1 },
  );
  if (seen.length > 0) return;

  // 1. Append raw event to ledger (PK = signed-body eventId)
  await k9o.tables.upsert(
    "github_events",
    {
      delivery_id: event.eventId,
      event_type: event.eventType,
      action: event.action,
      repository_id: event.repositoryId,
      payload: ledgerPayload(event.eventType, event.action, event.payload),
      received_at: new Date(event.receivedAtMs).toISOString(),
    },
    { conflictTarget: ["delivery_id"] },
  );

  // 2. Upsert materialised entity rows — only non-null rows for this event type
  const repoRow = extractRepositoryRow(event);
  if (repoRow) {
    await k9o.tables.upsert(
      "github_repositories",
      {
        repository_id: repoRow.repositoryId,
        full_name: repoRow.fullName,
        owner_type: repoRow.ownerType,
        is_private: repoRow.isPrivate,
        default_branch: repoRow.defaultBranch,
        description: repoRow.description,
        html_url: repoRow.htmlUrl,
        pushed_at_seconds: repoRow.pushedAtSeconds,
        last_event_at: new Date(repoRow.lastEventAtMs).toISOString(),
      },
      { conflictTarget: ["repository_id"] },
    );
  }

  const prRow = extractPullRequestRow(event);
  if (prRow) {
    await k9o.tables.upsert(
      "github_pull_requests",
      {
        repository_id: prRow.repositoryId,
        pr_number: prRow.prNumber,
        global_id: prRow.globalId,
        state: prRow.state,
        merged: prRow.merged,
        title: prRow.title,
        head_ref: prRow.headRef,
        base_ref: prRow.baseRef,
        html_url: prRow.htmlUrl,
        created_at_seconds: prRow.createdAtSeconds,
        updated_at_seconds: prRow.updatedAtSeconds,
        last_event_at: new Date(prRow.lastEventAtMs).toISOString(),
      },
      { conflictTarget: ["repository_id", "pr_number"] },
    );
  }

  const issueRow = extractIssueRow(event);
  if (issueRow) {
    await k9o.tables.upsert(
      "github_issues",
      {
        repository_id: issueRow.repositoryId,
        issue_number: issueRow.issueNumber,
        global_id: issueRow.globalId,
        state: issueRow.state,
        title: issueRow.title,
        html_url: issueRow.htmlUrl,
        labels: issueRow.labels,
        created_at_seconds: issueRow.createdAtSeconds,
        updated_at_seconds: issueRow.updatedAtSeconds,
        last_event_at: new Date(issueRow.lastEventAtMs).toISOString(),
      },
      { conflictTarget: ["repository_id", "issue_number"] },
    );
  }

  const releaseRow = extractReleaseRow(event);
  if (releaseRow) {
    await k9o.tables.upsert(
      "github_releases",
      {
        repository_id: releaseRow.repositoryId,
        release_id: releaseRow.releaseId,
        tag_name: releaseRow.tagName,
        name: releaseRow.name,
        draft: releaseRow.draft,
        prerelease: releaseRow.prerelease,
        html_url: releaseRow.htmlUrl,
        published_at_seconds: releaseRow.publishedAtSeconds,
        last_event_at: new Date(releaseRow.lastEventAtMs).toISOString(),
      },
      { conflictTarget: ["repository_id", "release_id"] },
    );
  }

  // 3. Advance sync-state cursor for this account.
  // The full row (scope, token_expires_at, installed_at) is written at install-complete;
  // cursor-advance only updates last_delivery_id + last_event_received.
  // account_login fallback: senderLogin from the event (set at install; consistent sender).
  if (event.senderLogin) {
    await k9o.tables.upsert(
      "github_sync_state",
      {
        account_login: event.senderLogin,
        last_delivery_id: event.eventId,
        last_event_received: new Date(event.receivedAtMs).toISOString(),
      },
      { conflictTarget: ["account_login"] },
    );
  }
}
