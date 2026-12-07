// Illustrative: shows the shape of the call. Replace the placeholders for your project.
// Start a workflow run.

import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const github = k9o.extensions.get("github");

try {
  const result = await github.actions.dispatch({
    body: {
      "owner": "<owner>",
      "repo": "<repo>",
      "workflow": "<workflow>",
      "ref": "<ref>"
    },
  });
  console.log(result);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
}
