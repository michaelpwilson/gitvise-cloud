# The default-branch preview container. One per repository, run by PreviewContainer (src/previews/preview-container.ts).
# The supervisor unpacks the commit and runs its `preview` command on port 3000. It needs only Node 22 and tar.
FROM node:22-bookworm-slim

WORKDIR /opt/preview
COPY supervisor.mjs /opt/preview/supervisor.mjs

# The supervisor's control port and the app's port. Only the control port is the container's default.
EXPOSE 8080 3000

CMD ["node", "/opt/preview/supervisor.mjs"]
