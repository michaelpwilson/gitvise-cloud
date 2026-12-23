# syntax=docker/dockerfile:1
#
# GitVise check image: the sandbox image (agent, git, toolchain) with the gitvise repository's own dependencies
# installed into /workspace. The agent checks a commit out over them, and check.mjs typechecks and tests it. The
# container has no network, so everything a check needs is installed here, at build time.
#
# Build context is apps/edge-gateway. Run `npm run sync:native` and `npm run sync:check-deps` first.
# Rebuild whenever gitvise's package-lock.json changes: check.mjs refuses to run against a different lockfile.

FROM rust:1-bookworm AS native-build
WORKDIR /src
COPY native/git-engine/ ./git-engine/
RUN cargo build --release --manifest-path git-engine/Cargo.toml --lib \
 && mkdir -p /out \
 && cp git-engine/target/release/libgit_engine.so /out/git-engine.linux-x64-gnu.node

FROM node:24-bookworm-slim AS runtime

RUN apt-get update \
 && apt-get install -y --no-install-recommends git zstd ca-certificates tini build-essential python3 python-is-python3 python3-pip pkg-config \
 && rm -rf /var/lib/apt/lists/*

# NODE_ENV is deliberately not "production": the tests need the development dependencies.
ENV PORT=8080 \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    GITVISE_WORKSPACE=/workspace \
    GITVISE_REPO=/var/gitvise/repo.git \
    GITVISE_NATIVE_ENGINE=/opt/gitvise/native/git-engine.linux-x64-gnu.node \
    NX_DAEMON=false \
    CI=true

COPY --from=native-build /out/git-engine.linux-x64-gnu.node /opt/gitvise/native/
COPY container/agent.mjs /opt/gitvise/agent.mjs
COPY check/check.mjs /opt/gitvise/check/check.mjs

RUN mkdir -p /workspace /var/gitvise \
 && chown -R node:node /workspace /var/gitvise

USER node
WORKDIR /workspace

# Installed as the node user, so the checkout that lands on top can overwrite package.json and the lockfile.
# Install scripts are skipped: nothing a typecheck or a test needs comes from one, and they would run unreviewed code.
COPY --chown=node:node check/deps/ /workspace/
RUN npm ci --ignore-scripts --no-audit --no-fund \
 && npm cache clean --force

USER root
RUN sha256sum /workspace/package-lock.json > /opt/gitvise/check/lock.sha256
USER node

EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--"]
# A command run in the sandbox shares this process's user. SIGUSR1 would open an inspector it could drive.
CMD ["node", "--disable-sigusr1", "/opt/gitvise/agent.mjs"]
