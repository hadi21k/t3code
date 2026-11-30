# T3 Code server image for a sealed instance: `t3 serve` with every piece of state on /data.
# Built by .github/workflows/fork-server-image.yml from a commit of main; see
# docs/operations/fork-server.md for running it.
#
#   docker build -f packaging/server/Dockerfile -t t3code-server .

ARG NODE_VERSION=26.13.1

FROM node:${NODE_VERSION}-bookworm AS build
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates curl git python3 \
  && rm -rf /var/lib/apt/lists/*
ENV PATH=/root/.local/share/vite-plus/bin:/root/.local/share/vite-plus/fallback-bin:$PATH
WORKDIR /src
# The same Vite+ version CI uses: the catalog's, as .github/actions/setup-ci-deps reads it.
COPY pnpm-workspace.yaml ./
RUN VP_VERSION="$(sed -nE 's/^  vite-plus: ([0-9][^ ]*)$/\1/p' pnpm-workspace.yaml)" \
  && test -n "$VP_VERSION" \
  && curl -fsSL https://vite.plus | VP_VERSION="$VP_VERSION" bash
COPY . .
RUN vp i --frozen-lockfile \
  && vp run --filter t3 build \
  && pnpm --filter t3 deploy --prod /out

FROM node:${NODE_VERSION}-bookworm-slim
# Provider CLIs the owner signs in to on the server. Override the versions with --build-arg.
ARG CLAUDE_CODE_VERSION=2.1.332
ARG CODEX_VERSION=0.172.0
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git openssh-client ripgrep tini \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g --omit=dev "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    "@openai/codex@${CODEX_VERSION}" \
  && npm cache clean --force
COPY --from=build /out /opt/t3
COPY packaging/server/entrypoint.sh /usr/local/bin/t3-entrypoint
RUN chmod +x /opt/t3/dist/bin.mjs /usr/local/bin/t3-entrypoint \
  && ln -s /opt/t3/dist/bin.mjs /usr/local/bin/t3 \
  && mkdir -p /data/projects \
  && chown -R node:node /data

# /data is the only state: HOME holds provider logins, git and ssh config; T3CODE_HOME holds the
# database, settings, secrets, worktrees and logs; projects holds the clones.
ENV HOME=/data/home \
  T3CODE_HOME=/data/t3 \
  T3CODE_PORT=3773 \
  NODE_ENV=production
VOLUME ["/data"]
USER node
WORKDIR /data/projects
EXPOSE 3773
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/t3-entrypoint"]
CMD ["t3", "serve", "--host", "0.0.0.0"]
