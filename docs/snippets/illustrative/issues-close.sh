# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Close an issue.
curl -X POST "<gateway-url>/@<project-slug>/extensions/github/api/issues/<number>/close" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "owner": "<owner>",
  "repo": "<repo>"
}'
