# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Read the newest ledger rows from the table the extension fills.
curl -X POST "<gateway-url>/@<project-slug>/query" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "sql": "SELECT event_type, action, repository_id FROM github_events ORDER BY received_at DESC LIMIT 10",
  "params": []
}'
