# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Start a workflow run.
curl -X POST "<gateway-url>/@<project-slug>/extensions/github/api/actions/dispatch" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "owner": "<owner>",
  "repo": "<repo>",
  "workflow": "<workflow>",
  "ref": "<ref>"
}'
