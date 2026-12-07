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
