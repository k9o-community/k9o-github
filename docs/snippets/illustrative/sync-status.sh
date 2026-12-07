# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Console status of the recorded data.
curl -X GET "<gateway-url>/@<project-slug>/extensions/github/api/sync/status?installation_id=<installation-id>" \
  -H "Authorization: Bearer <operator-token>"
