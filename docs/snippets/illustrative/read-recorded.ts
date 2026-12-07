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
