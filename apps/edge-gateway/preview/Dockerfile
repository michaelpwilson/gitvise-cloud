# The preview container. One per repository's default branch and one per open pull request, run by PreviewContainer
# (src/previews/preview-container.ts).
# The supervisor unpacks the commit and runs its `preview` command on port 3000. It needs only Node 22 and tar.
# A pull request's preview may start from package.json instead, which needs npm: the Node image has it.
FROM node:22-bookworm-slim

WORKDIR /opt/preview
COPY supervisor.mjs package-preview.mjs readiness.mjs /opt/preview/

# The supervisor's control port and the app's port. Only the control port is the container's default.
EXPOSE 8080 3000

CMD ["node", "/opt/preview/supervisor.mjs"]
