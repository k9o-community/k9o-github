/**
 * k9o-github: extension-emitted error codes.
 *
 * The `GITHUB_*` codes are the extension's own (namespace boundary Rule 2). The platform's `K9O_*` codes
 * (`K9O_STATE_CONFLICT`, `K9O_FEATURE_DISABLED`, `K9O_RATE_LIMITED`, `K9O_UPSTREAM_UNAVAILABLE`) are used here with
 * their platform meaning and are not redefined.
 */

export const GithubErrorCode = {
  /** GitHub answered 429, or 403 with `x-ratelimit-remaining: 0`. */
  API_RATE_LIMITED: "GITHUB_API_RATE_LIMITED",
  /** GitHub answered 410: the installation is suspended or gone. */
  INSTALLATION_SUSPENDED: "GITHUB_INSTALLATION_SUSPENDED",
  /** GitHub answered 404: the repository or item does not exist, or the credential cannot see it. */
  REPOSITORY_NOT_FOUND: "GITHUB_REPOSITORY_NOT_FOUND",
} as const satisfies Record<string, `GITHUB_${string}`>;

export type GithubErrorCode = (typeof GithubErrorCode)[keyof typeof GithubErrorCode];

/** HTTP status paired with each GithubErrorCode. */
export const GithubErrorHttpStatus: Record<GithubErrorCode, number> = {
  GITHUB_API_RATE_LIMITED: 503,
  GITHUB_INSTALLATION_SUSPENDED: 410,
  GITHUB_REPOSITORY_NOT_FOUND: 404,
} as const;
