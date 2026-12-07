ALTER TABLE github_releases ADD COLUMN author_login TEXT NOT NULL DEFAULT '';
ALTER TABLE github_issues ADD COLUMN author_login TEXT NOT NULL DEFAULT '';
ALTER TABLE github_pull_requests ADD COLUMN author_login TEXT NOT NULL DEFAULT '';
CREATE INDEX github_pull_requests_by_author
  ON github_pull_requests (repository_id, author_login);
ALTER TABLE github_repositories ADD COLUMN owner_login TEXT NOT NULL DEFAULT '';
ALTER TABLE github_events ADD COLUMN sender_login TEXT NOT NULL DEFAULT '';
CREATE TABLE github_sync_state (
  account_login        TEXT PRIMARY KEY,
  scope                TEXT NOT NULL,
  last_delivery_id     TEXT,
  last_event_received  TIMESTAMPTZ,
  token_expires_at     BIGINT NOT NULL DEFAULT 0,
  installed_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
