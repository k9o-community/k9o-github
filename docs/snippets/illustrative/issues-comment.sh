# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Comment on an issue or pull request.
curl -X POST "<gateway-url>/@<project-slug>/extensions/github/api/issues/<number>/comments" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "owner": "<owner>",
  "repo": "<repo>",
  "body": "<body>"
}'
