-- k9o-github: drop the table nothing in the packaged function creates (and the status route that read it), and stop storing the GitHub logins of people.
DROP TABLE github_sync_state;
DROP INDEX github_pull_requests_by_author;
ALTER TABLE github_events DROP COLUMN sender_login;
ALTER TABLE github_repositories DROP COLUMN owner_login;
ALTER TABLE github_pull_requests DROP COLUMN author_login;
ALTER TABLE github_issues DROP COLUMN author_login;
ALTER TABLE github_releases DROP COLUMN author_login;
