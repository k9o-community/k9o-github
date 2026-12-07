# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Open a pull request, then merge it.
curl -X POST "<gateway-url>/@<project-slug>/extensions/github/api/pulls" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "owner": "<owner>",
  "repo": "<repo>",
  "title": "Update the readme",
  "head": "<head-branch>",
  "base": "main",
  "body": "Opened through the extension."
}'

curl -X POST "<gateway-url>/@<project-slug>/extensions/github/api/pulls/<pull-number>/merge" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "owner": "<owner>",
  "repo": "<repo>",
  "merge_method": "squash"
}'
