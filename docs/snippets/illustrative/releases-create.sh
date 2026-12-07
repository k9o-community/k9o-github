# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Create a release.
curl -X POST "<gateway-url>/@<project-slug>/extensions/github/api/releases" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "owner": "<owner>",
  "repo": "<repo>",
  "tag_name": "<tag-name>"
}'
