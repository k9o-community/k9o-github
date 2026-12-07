# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Create an issue, then list the repositories of the same owner.
curl -X POST "<gateway-url>/@<project-slug>/extensions/github/api/issues" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "owner": "<owner>",
  "repo": "<repo>",
  "title": "Test issue",
  "body": "Created through the extension.",
  "labels": [
    "bug"
  ]
}'

curl -X GET "<gateway-url>/@<project-slug>/extensions/github/api/repos?owner=<owner>&per_page=10" \
  -H "Authorization: Bearer <operator-token>"
