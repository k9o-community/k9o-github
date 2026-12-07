-- k9o-github — initial schema (6 tables).
--
-- All tables live in the per-project extension schema k9o_<proj_id>_ext_github
-- (declared by the platform applicator from manifest.schema.tables; this
-- migration creates them without the schema prefix — the applicator wraps
-- the migration with SET search_path).
--
-- Raw event ledger + 4 materialised entity tables + per-account sync state.

CREATE TABLE github_events (
  delivery_id     TEXT PRIMARY KEY,                  -- GitHub X-GitHub-Delivery GUID (dedupes redeliveries)
  event_type      TEXT NOT NULL,                     -- "push" | "pull_request" | ...
  action          TEXT NOT NULL DEFAULT '',          -- "opened" | "closed" | "merged" | ...
  repository_id   BIGINT NOT NULL DEFAULT 0,
  sender_login    TEXT NOT NULL DEFAULT '',
  payload         JSONB NOT NULL,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX github_events_by_repo_received
  ON github_events (repository_id, received_at DESC);
CREATE INDEX github_events_by_type
  ON github_events (event_type, received_at DESC);

CREATE TABLE github_repositories (
  repository_id     BIGINT PRIMARY KEY,              -- GitHub numeric ID (stable across renames)
  full_name         TEXT NOT NULL,                   -- "acme/api"
  owner_login       TEXT NOT NULL,
  owner_type        TEXT NOT NULL,                   -- "User" | "Organization"
  is_private        BOOLEAN NOT NULL DEFAULT false,
  default_branch    TEXT NOT NULL DEFAULT 'main',
  description       TEXT NOT NULL DEFAULT '',
  html_url          TEXT NOT NULL,
  pushed_at_seconds BIGINT NOT NULL DEFAULT 0,
  last_event_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX github_repositories_by_full_name
  ON github_repositories (lower(full_name));

CREATE TABLE github_pull_requests (
  repository_id          BIGINT NOT NULL,
  pr_number              INTEGER NOT NULL,
  global_id              BIGINT NOT NULL,
  state                  TEXT NOT NULL,              -- "open" | "closed"
  merged                 BOOLEAN NOT NULL DEFAULT false,
  title                  TEXT NOT NULL,
  author_login           TEXT NOT NULL,
  head_ref               TEXT NOT NULL,
  base_ref               TEXT NOT NULL,
  html_url               TEXT NOT NULL,
  created_at_seconds     BIGINT NOT NULL,
  updated_at_seconds     BIGINT NOT NULL,
  last_event_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, pr_number)
);

CREATE INDEX github_pull_requests_by_state
  ON github_pull_requests (repository_id, state);
CREATE INDEX github_pull_requests_by_author
  ON github_pull_requests (repository_id, author_login);

CREATE TABLE github_issues (
  repository_id        BIGINT NOT NULL,
  issue_number         INTEGER NOT NULL,
  global_id            BIGINT NOT NULL,
  state                TEXT NOT NULL,                -- "open" | "closed"
  title                TEXT NOT NULL,
  author_login         TEXT NOT NULL,
  html_url             TEXT NOT NULL,
  labels               JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at_seconds   BIGINT NOT NULL,
  updated_at_seconds   BIGINT NOT NULL,
  last_event_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, issue_number)
);

CREATE INDEX github_issues_by_state
  ON github_issues (repository_id, state);

CREATE TABLE github_releases (
  repository_id          BIGINT NOT NULL,
  release_id             BIGINT NOT NULL,
  tag_name               TEXT NOT NULL,
  name                   TEXT NOT NULL DEFAULT '',
  draft                  BOOLEAN NOT NULL DEFAULT false,
  prerelease             BOOLEAN NOT NULL DEFAULT false,
  author_login           TEXT NOT NULL,
  html_url               TEXT NOT NULL,
  published_at_seconds   BIGINT NOT NULL DEFAULT 0,
  last_event_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (repository_id, release_id)
);

CREATE INDEX github_releases_by_tag
  ON github_releases (repository_id, tag_name);

CREATE TABLE github_sync_state (
  account_login        TEXT PRIMARY KEY,             -- OAuth installer's login (user or org)
  scope                TEXT NOT NULL,
  last_delivery_id     TEXT,                         -- last-seen X-GitHub-Delivery
  last_event_received  TIMESTAMPTZ,
  token_expires_at     BIGINT NOT NULL DEFAULT 0,    -- unix seconds; 0 = non-expiring (default)
  installed_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
