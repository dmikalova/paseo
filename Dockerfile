# The Paseo image that den runs: upstream Paseo plus the agent CLIs and the
# tools that the standard project check needs.
# renovate: datasource=docker depName=ghcr.io/getpaseo/paseo
ARG PASEO_VERSION=0.23.0
FROM ghcr.io/getpaseo/paseo:${PASEO_VERSION}

ARG TARGETARCH
# renovate: datasource=npm depName=@anthropic-ai/claude-code
ARG CLAUDE_CODE_VERSION=2.1.358
# renovate: datasource=npm depName=@notionhq/notion-mcp-server
ARG NOTION_MCP_VERSION=2.5.2
# renovate: datasource=npm depName=chrome-devtools-mcp
ARG CHROME_DEVTOOLS_MCP_VERSION=1.17.0
# renovate: datasource=npm depName=modern-web-guidance
ARG MODERN_WEB_GUIDANCE_VERSION=1.0.5
# renovate: datasource=github-releases depName=cli/cli
ARG GH_VERSION=2.103.2
# renovate: datasource=golang-version depName=go
ARG GO_VERSION=1.27.3
# renovate: datasource=github-releases depName=magefile/mage
ARG MAGE_VERSION=1.17.2
# renovate: datasource=github-releases depName=evilmartians/lefthook
ARG LEFTHOOK_VERSION=2.2.2
# renovate: datasource=github-releases depName=dmikalova/project-standards
ARG PROJECT_STANDARDS_VERSION=1.36.0
# renovate: datasource=github-releases depName=dmikalova/tasks
ARG TASKS_VERSION=1.35.0
# renovate: datasource=npm depName=vite-plus
ARG VITE_PLUS_VERSION=1.12.0
# renovate: datasource=npm depName=pnpm
ARG PNPM_VERSION=12.30.1
# renovate: datasource=github-releases depName=denoland/deno
ARG DENO_VERSION=2.9.10
# renovate: datasource=github-releases depName=opentofu/opentofu
ARG OPENTOFU_VERSION=1.13.13
# renovate: datasource=github-releases depName=terramate-io/terramate
ARG TERRAMATE_VERSION=0.17.4
# renovate: datasource=github-releases depName=getsops/sops
ARG SOPS_VERSION=3.13.3
# renovate: datasource=docker depName=google/cloud-sdk
ARG GCLOUD_VERSION=596.0.2

USER root

RUN set -eux; \
    npm install -g \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      "@notionhq/notion-mcp-server@${NOTION_MCP_VERSION}" \
      "chrome-devtools-mcp@${CHROME_DEVTOOLS_MCP_VERSION}" \
      "modern-web-guidance@${MODERN_WEB_GUIDANCE_VERSION}"; \
    npm cache clean --force

# One go install for each module: go refuses packages from different modules
# in one command.
RUN set -eux; \
    curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${TARGETARCH}.tar.gz" \
      | tar -xz -C /usr/local; \
    curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz" \
      | tar -xz -C /usr/local --strip-components=1 "gh_${GH_VERSION}_linux_${TARGETARCH}/bin/gh"; \
    for pkg in \
      "github.com/magefile/mage@v${MAGE_VERSION}" \
      "github.com/evilmartians/lefthook/v2@v${LEFTHOOK_VERSION}" \
      "github.com/dmikalova/project-standards/cmd/project-standards@v${PROJECT_STANDARDS_VERSION}" \
      "github.com/dmikalova/tasks/cmd/tasks@v${TASKS_VERSION}"; do \
      GOBIN=/usr/local/bin GOPATH=/tmp/go GOCACHE=/tmp/gocache /usr/local/go/bin/go install "$pkg"; \
    done; \
    rm -rf /tmp/go /tmp/gocache

# The tools that the shared lefthook hooks of project-standards call: vp for
# Node projects, deno, tofu and terramate. The infrastructure stacks read SOPS
# files, so sops is here too. vp needs pnpm to install the packages of a
# project. The vp of this package ignores the version that a project pins, so
# the wrapper in usr/local/bin/vp replaces its link.
RUN set -eux; \
    npm install -g "vite-plus@${VITE_PLUS_VERSION}" "pnpm@${PNPM_VERSION}"; \
    npm cache clean --force; \
    rm /usr/local/bin/vp

RUN set -eux; \
    case "$TARGETARCH" in \
      amd64) deno_arch=x86_64; terramate_arch=x86_64 ;; \
      arm64) deno_arch=aarch64; terramate_arch=arm64 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    deno="deno-${deno_arch}-unknown-linux-gnu.zip"; \
    tofu="tofu_${OPENTOFU_VERSION}_linux_${TARGETARCH}.tar.gz"; \
    terramate="terramate_${TERRAMATE_VERSION}_linux_${terramate_arch}.tar.gz"; \
    sops="sops-v${SOPS_VERSION}.linux.${TARGETARCH}"; \
    apt-get update; \
    apt-get install -y --no-install-recommends unzip; \
    rm -rf /var/lib/apt/lists/*; \
    mkdir /tmp/tools; \
    cd /tmp/tools; \
    fetch() { \
      curl -fsSL -o "$3" "https://github.com/$1/$3"; \
      curl -fsSL -o sums "https://github.com/$1/$2"; \
      grep -F "  $3" sums | sha256sum -c -; \
    }; \
    fetch "denoland/deno/releases/download/v${DENO_VERSION}" "${deno}.sha256sum" "$deno"; \
    fetch "opentofu/opentofu/releases/download/v${OPENTOFU_VERSION}" "tofu_${OPENTOFU_VERSION}_SHA256SUMS" "$tofu"; \
    fetch "terramate-io/terramate/releases/download/v${TERRAMATE_VERSION}" checksums.txt "$terramate"; \
    fetch "getsops/sops/releases/download/v${SOPS_VERSION}" "sops-v${SOPS_VERSION}.checksums.txt" "$sops"; \
    unzip -q "$deno" deno -d /usr/local/bin; \
    tar -xzf "$tofu" -C /usr/local/bin --no-same-owner tofu; \
    tar -xzf "$terramate" -C /usr/local/bin --no-same-owner terramate; \
    install -m 0755 "$sops" /usr/local/bin/sops; \
    cd /; \
    rm -rf /tmp/tools

# Rootless podman, so that agents can build and run containers. podman-docker
# gives the docker command. newuidmap and newgidmap get file capabilities in
# place of the setuid bit: in the den container, the setuid helper cannot
# write the ID map of the inner user namespace.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      podman podman-docker crun uidmap fuse-overlayfs catatonit libcap2-bin; \
    rm -rf /var/lib/apt/lists/*; \
    touch /etc/containers/nodocker; \
    chmod u-s /usr/bin/newuidmap /usr/bin/newgidmap; \
    setcap cap_setuid=ep /usr/bin/newuidmap; \
    setcap cap_setgid=ep /usr/bin/newgidmap

# Headless Chromium for the UI checks of the repos (chromedp finds it on the
# PATH) and for the chrome-devtools MCP server. The Debian package follows
# the security updates of bookworm.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji; \
    rm -rf /var/lib/apt/lists/*

# gcloud and bq, to read logs, metrics and costs. apt checks the signature of
# the repository.
RUN set -eux; \
    curl -fsSL -o /usr/share/keyrings/cloud.google.asc https://packages.cloud.google.com/apt/doc/apt-key.gpg; \
    echo "deb [signed-by=/usr/share/keyrings/cloud.google.asc] https://packages.cloud.google.com/apt cloud-sdk main" \
      >/etc/apt/sources.list.d/google-cloud-sdk.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends "google-cloud-cli=${GCLOUD_VERSION}-0"; \
    rm -rf /var/lib/apt/lists/*; \
    gcloud version

# paseo-setup installs the Antigravity CLI in ~/.local/bin.
ENV PATH=/usr/local/go/bin:/home/paseo/go/bin:/home/paseo/.local/bin:${PATH}

# The root filesystem is read-only on den. Renovate updates the CLIs in the
# image, so these CLIs must not try to update themselves. The Antigravity CLI
# is in the home, and it updates itself.
ENV DISABLE_AUTOUPDATER=1 \
    CLOUDSDK_COMPONENT_MANAGER_DISABLE_UPDATE_CHECK=1 \
    CLOUDSDK_CORE_DISABLE_PROMPTS=1 \
    CLOUDSDK_CORE_DISABLE_USAGE_REPORTING=1

# Claude Code loads the schema of an MCP tool only when it needs the tool.
# This forces tool search on, also for the local model server.
ENV ENABLE_TOOL_SEARCH=true

# Podman needs a runtime directory. paseo-setup makes it on the /tmp tmpfs.
ENV XDG_RUNTIME_DIR=/tmp/run-paseo

# Download caches go under ~/.cache. den mounts a cache area there, so the
# caches stay out of the backup of the home directory. OpenTofu shares its
# providers between all stacks. It does not make this folder, so paseo-setup
# does.
ENV GOMODCACHE=/home/paseo/.cache/go-mod \
    npm_config_cache=/home/paseo/.cache/npm \
    npm_config_store_dir=/home/paseo/.cache/pnpm-store \
    TF_PLUGIN_CACHE_DIR=/home/paseo/.cache/tofu-plugins

# Managed settings: agents and project files cannot override these keys.
# paseo: the agent profiles and the system prompt, see the README.
# gitconfig: git uses the gh token for github.com.
# containers, subuid and subgid: the nested podman setup.
COPY etc/ /etc/
# paseo-setup is the start-up setup script, paseo-trust marks folders as
# trusted in Claude Code, notion-mcp starts the Notion MCP server, modern-web
# searches the web guides, and vp runs the Vite+ of the project. See the README.
COPY --chmod=0755 usr/local/bin/ /usr/local/bin/
# The agent skills and the references that they cite. paseo-setup links them
# into the skills folder of each agent. See the README.
COPY .agents/skills/ /usr/share/paseo/agents/skills/
COPY .agents/references/ /usr/share/paseo/agents/references/
# The plugins. Paseo compiles them in memory, so they stay read-only here.
# paseo-setup installs each one as a directory source. See the README.
COPY plugins/ /usr/share/paseo/plugins/

# Start as the paseo user, not root. The upstream entrypoint then skips its
# chown and its drop to paseo. Under rootless podman, root in the container
# has no capabilities, so that chown fails on a bind mount.
USER paseo

# The setup script runs first and then execs the upstream entrypoint. den
# gives the container the capabilities that nested podman needs in its
# bounding set. Podman also makes them ambient for the paseo user, so setpriv
# clears them: Paseo and the agents run with no effective capabilities.
ENTRYPOINT ["/usr/bin/tini", "--", "setpriv", "--inh-caps=-all", "--ambient-caps=-all", \
  "/usr/local/bin/paseo-setup"]
