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
