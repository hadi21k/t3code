# T3 Code server image for a sealed instance: `t3 serve` with every piece of state on /data.
# Built by .github/workflows/fork-server-image.yml from a commit of main; see
# docs/operations/fork-server.md for running it.
#
#   docker build -f packaging/server/Dockerfile -t t3code-server .

ARG NODE_VERSION=26.13.1

FROM docker:29.8.1-cli AS docker-cli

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

# The full Debian image, not the slim one: the agents build and test the instance's projects here,
# so it carries the usual build toolchain (compilers, make, python3, headers) the way a developer
# machine does, and a project's install or test run does not stop on a missing system package.
FROM node:${NODE_VERSION}-bookworm
# Provider CLIs the owner signs in to on the server. Override the versions with --build-arg.
ARG CLAUDE_CODE_VERSION=2.1.332
ARG CODEX_VERSION=0.172.0
# Playwright whose browser dependency list is installed: the fork's locked version.
ARG PLAYWRIGHT_VERSION=1.64.1
# procps and lsof: the server reads process and port tables with them. gh: pull request features.
# The rest is the toolset projects' builds and tests commonly reach for: archives, PDF and image
# tools, media, database clients, Python packaging and jq.
# `playwright install-deps chromium` installs every system library and font a Chromium browser
# needs (T3's browser, a project's Puppeteer or Playwright tests, PDF rendering through cairo
# and pango): the server runs unprivileged, so it could not install them itself.
# iptables: the server rules each factory task container's network from a short-lived container of
# this image on its Docker engine, so a task reaches the internet only through the logged proxy.
# sudo without a password: on a sealed instance the agents may install what a project needs
# beyond this set (D37 in the factory plan). Root here is root in this container only; the
# Docker engine it reaches is the instance's own sidecar.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git iptables lsof \
    openssh-client procps ripgrep tini sudo \
    jq zip unzip xz-utils poppler-utils imagemagick ffmpeg \
    postgresql-client default-mysql-client sqlite3 redis-tools \
    python3-pip python3-venv \
  && npx -y "playwright@${PLAYWRIGHT_VERSION}" install-deps chromium \
  && echo "node ALL=(ALL) NOPASSWD:ALL" >/etc/sudoers.d/node \
  && chmod 0440 /etc/sudoers.d/node \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    >/etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g --omit=dev "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    "@openai/codex@${CODEX_VERSION}" \
  && npm cache clean --force
# The Docker CLI with its Compose and Buildx plugins (static builds). They talk to the instance's
# own Docker engine, a sidecar container, through the socket at DOCKER_HOST; without the sidecar
# Docker commands report that no engine answers. See docs/operations/fork-server.md.
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins /usr/local/libexec/docker/cli-plugins
COPY --from=build /out /opt/t3
COPY packaging/server/entrypoint.sh /usr/local/bin/t3-entrypoint
RUN chmod +x /opt/t3/dist/bin.mjs /usr/local/bin/t3-entrypoint \
  && ln -s /opt/t3/dist/bin.mjs /usr/local/bin/t3 \
  && mkdir -p /data/projects /var/run/t3-docker \
  && chown -R node:node /data

# /data is the only state: HOME holds provider logins, git and ssh config; T3CODE_HOME holds the
# database, settings, secrets, worktrees and logs; projects holds the clones. The CLIs live in a
# root-owned folder, so they update with a new image, never by themselves.
# T3CODE_SERVER_BROWSER_SANDBOX=0: Chrome's own sandbox needs user namespaces that container
# runtimes and hardened hosts block; the unprivileged container is the browser's sandbox instead.
ENV HOME=/data/home \
  T3CODE_HOME=/data/t3 \
  T3CODE_PORT=3773 \
  DISABLE_AUTOUPDATER=1 \
  DOCKER_HOST=unix:///var/run/t3-docker/docker.sock \
  T3CODE_SERVER_BROWSER_SANDBOX=0
VOLUME ["/data"]
USER node
WORKDIR /data/projects
EXPOSE 3773
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/t3-entrypoint"]
CMD ["t3", "serve", "--host", "0.0.0.0"]
