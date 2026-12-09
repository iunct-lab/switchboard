# The image of the stand-alone mode: the tools, versions and paths of the EC2 host (aws/host/devtools.sh,
# node.sh) in one image, built natively for arm64 or x86-64. HOME is /home/switchboard and the repositories live in
# /home/switchboard/repos, as on the host, so a task's cwd and ~/.claude/projects read the same in both. Build from the repository root:
#   docker build -t sb-local -f container/Dockerfile .
# The versions and sha256 below that the host pins too are checked against those scripts by container/versions.test.ts.
# The Docker pins, before the first stage so the base stage (the client) and the ci stage (the daemon) read the one copy
ARG DOCKER_VERSION=29.10.1
ARG DOCKER_SHA256=a38c8a9ef6d17bce07499bfd3a3688542274769dc3b4f75c06ea2705fe65053e
ARG DOCKER_SHA256_X86_64=061642059fa7f2ed9b2f04a327a951cff4249585cf04b2661c2a6539197c9962
# the rootless-extras tarball of the same version as DOCKER_VERSION, from the same upstream
ARG DOCKER_ROOTLESS_SHA256=9b677eb3bb0ce21c4e6aae3e44678309250f1aa6fbc95f66a94de7b88b04e45b
ARG DOCKER_ROOTLESS_SHA256_X86_64=11eb5fa9a88e5971e71713aa277dbd916b7d368c6625844cacffa1c42b8df60c
FROM public.ecr.aws/amazonlinux/amazonlinux:2023 AS base

# diffutils: sb-rescue makes the diff of a new release with `diff -ruN` for its check; without it no release is ever checked
# awscli-2: a work machine asks the uplink bucket through the aws CLI (docs/design/work-machine.md); the host takes the distribution's too
RUN dnf install -y -q git sqlite unzip tar xz gzip shadow-utils findutils jq diffutils awscli-2 && dnf clean all

# pinned as in aws/host/devtools.sh and node.sh (same versions, same URLs, same sha256). The unsuffixed sha256 are the arm64 ones the
# host pins; <NAME>_SHA256_X86_64 is the same version's x86-64 file from the same upstream release
ARG DOCKER_VERSION
ARG DOCKER_SHA256
ARG DOCKER_SHA256_X86_64
ARG COMPOSE_VERSION=5.8.1
ARG COMPOSE_SHA256=e169103deb35aa6633a78eca0a2a0658275d573dd689a33c839c71badfa00cce
ARG COMPOSE_SHA256_X86_64=cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359
ARG UV_VERSION=0.13.12
ARG UV_SHA256=33566e9a9736a658745e843cae59e9d749c46b370ec1a96394a1bbae4cfc64bc
ARG UV_SHA256_X86_64=0bc2e0afabc7791518b20545e54bc5dec8c401b4063ce4b5060133a73210f8ee
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_SHA256=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
ARG GITLEAKS_SHA256_X86_64=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
ARG NODE_VERSION=24.23.0
ARG NODE_SHA256=2887a787e600588c0bac69748f8544b5627aff1e6957634225e6f59940297d7b
ARG NODE_SHA256_X86_64=2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369
# pinned here only (the host installs gh from the distribution's repository, and claude and codex at the latest)
ARG GH_VERSION=2.103.3
ARG GH_SHA256=ee32df2323c8847f5fac6cb6b4b69ca75828e9329a8f22f677021f7b3306ce63
ARG GH_SHA256_X86_64=4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d
ARG GH_STACK_VERSION=v0.3.0
ARG GH_STACK_SHA256=803ec91eeba9b2ac38827e299a79830fe75ca7284f0c28d60e6a2704bb34ed13
ARG GH_STACK_SHA256_X86_64=957e822cfa7e435cd84a297cd96c419b58e51e3ac58be249762c24bd9e45099b
ARG BUN_VERSION=1.4.4
ARG CLAUDE_VERSION=2.1.322
ARG CODEX_VERSION=0.167.0

# fetch <url> <sha256> <file>: download and refuse anything whose checksum differs. The CPU is chosen by uname -m (not buildkit's
# TARGETARCH, so the classic builder works too); each upstream names its files differently, hence the names below
RUN set -eu; \
  M="$(uname -m)"; \
  case "$M" in \
    x86_64) CPU=x86_64; GL=x64; GH_CPU=amd64; NODE_CPU=x64; \
      DOCKER_SHA="$DOCKER_SHA256_X86_64"; COMPOSE_SHA="$COMPOSE_SHA256_X86_64"; UV_SHA="$UV_SHA256_X86_64"; GITLEAKS_SHA="$GITLEAKS_SHA256_X86_64"; \
      GH_SHA="$GH_SHA256_X86_64"; NODE_SHA="$NODE_SHA256_X86_64"; GH_STACK_SHA="$GH_STACK_SHA256_X86_64" ;; \
    aarch64) CPU=aarch64; GL=arm64; GH_CPU=arm64; NODE_CPU=arm64; \
      DOCKER_SHA="$DOCKER_SHA256"; COMPOSE_SHA="$COMPOSE_SHA256"; UV_SHA="$UV_SHA256"; GITLEAKS_SHA="$GITLEAKS_SHA256"; \
      GH_SHA="$GH_SHA256"; NODE_SHA="$NODE_SHA256"; GH_STACK_SHA="$GH_STACK_SHA256" ;; \
    *) echo "unsupported CPU: $M" >&2; exit 1 ;; \
  esac; \
  fetch() { curl -fsSL -o "$3" "$1" && echo "$2  $3" | sha256sum -c --quiet -; }; \
  DL="$(mktemp -d)"; \
  fetch "https://download.docker.com/linux/static/stable/$CPU/docker-$DOCKER_VERSION.tgz" "$DOCKER_SHA" "$DL/docker.tgz"; \
  tar --no-same-owner -xzf "$DL/docker.tgz" -C /usr/local/bin --strip-components=1 docker/docker; \
  fetch "https://github.com/docker/compose/releases/download/v$COMPOSE_VERSION/docker-compose-linux-$CPU" "$COMPOSE_SHA" "$DL/compose"; \
  install -D -m 755 "$DL/compose" /usr/local/lib/docker/cli-plugins/docker-compose; \
  fetch "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-$CPU-unknown-linux-gnu.tar.gz" "$UV_SHA" "$DL/uv.tar.gz"; \
  tar --no-same-owner -xzf "$DL/uv.tar.gz" -C /usr/local/bin --strip-components=1 uv-$CPU-unknown-linux-gnu/uv uv-$CPU-unknown-linux-gnu/uvx; \
  fetch "https://github.com/gitleaks/gitleaks/releases/download/v$GITLEAKS_VERSION/gitleaks_${GITLEAKS_VERSION}_linux_$GL.tar.gz" "$GITLEAKS_SHA" "$DL/gitleaks.tar.gz"; \
  tar --no-same-owner -xzf "$DL/gitleaks.tar.gz" -C /usr/local/bin gitleaks; \
  fetch "https://github.com/cli/cli/releases/download/v$GH_VERSION/gh_${GH_VERSION}_linux_$GH_CPU.tar.gz" "$GH_SHA" "$DL/gh.tar.gz"; \
  tar --no-same-owner -xzf "$DL/gh.tar.gz" -C /usr/local --strip-components=1 "gh_${GH_VERSION}_linux_$GH_CPU/bin/gh"; \
  fetch "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$NODE_CPU.tar.xz" "$NODE_SHA" "$DL/node.tar.xz"; \
  mkdir -p /usr/local/lib/nodejs; \
  tar --no-same-owner -xJf "$DL/node.tar.xz" -C /usr/local/lib/nodejs --strip-components=1; \
  for b in node npm npx; do ln -sf "/usr/local/lib/nodejs/bin/$b" "/usr/local/bin/$b"; done; \
  fetch "https://github.com/github/gh-stack/releases/download/$GH_STACK_VERSION/linux-$GH_CPU" "$GH_STACK_SHA" "$DL/gh-stack"; \
  D=/home/switchboard/.local/share/gh/extensions/gh-stack; \
  install -D -m 755 "$DL/gh-stack" "$D/gh-stack"; \
  printf 'owner: github\nname: gh-stack\nhost: github.com\ntag: %s\nispinned: true\npath: %s/gh-stack\n' "$GH_STACK_VERSION" "$D" > "$D/manifest.yml"; \
  rm -rf "$DL"

# bun, claude and codex, from npm at a pinned version (bun is the host's version; the host takes the latest of claude and codex). The npm package of bun only has bun.exe next to
# the binary process.execPath names; tests put dirname(process.execPath) on a narrow PATH and run `bun` from it (as on the host, ~/.bun/bin), so `bun` is a link there
RUN npm install -g --no-fund --no-audit "bun@$BUN_VERSION" "@anthropic-ai/claude-code@$CLAUDE_VERSION" "@openai/codex@$CODEX_VERSION" \
  && for b in bun claude codex; do ln -sf "/usr/local/lib/nodejs/bin/$b" "/usr/local/bin/$b"; done \
  && ln -s bun.exe /usr/local/lib/nodejs/lib/node_modules/bun/bin/bun \
  && npm cache clean --force

# Playwright's Chromium at the host's pin (aws/host/devtools.sh) and Noto Sans and Noto Sans CJK JP for the screenshots, in the base
# stage so that the stand-alone image and the ci stage both have them: a task in the container runs the screens audit and the e2e scripts
ARG PLAYWRIGHT_VERSION=1.65.2
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN dnf install -y -q fontconfig google-noto-sans-fonts google-noto-sans-cjk-ttc-fonts nss atk at-spi2-atk \
    cups-libs libdrm libxkbcommon libXcomposite libXdamage libXrandr mesa-libgbm pango alsa-lib \
  && dnf clean all \
  && npx -y "playwright@$PLAYWRIGHT_VERSION" install chromium \
  && chmod -R a+rX /opt/playwright \
  && ln -s "$(ls -d /opt/playwright/chromium-*/chrome-linux*/chrome | sort -V | tail -1)" /usr/local/bin/chromium \
  && npm cache clean --force
ENV CHROME_BIN=/usr/local/bin/chromium

# the user, its HOME, and the five paths that container/compose.yaml mounts volumes on (a new named volume takes the
# owner of the directory it covers, so the daemon can write to them); what gh-stack's install above made is the user's
RUN useradd -u 1000 -m -d /home/switchboard switchboard \
  && mkdir -p /home/switchboard/.switchboard /home/switchboard/.claude /home/switchboard/.codex /home/switchboard/repos /home/switchboard/Knowledge \
  && chown -R switchboard:switchboard /home/switchboard
ENV HOME=/home/switchboard

# the stage that CI runs in, off the host (sb-offload: `docker build --target ci`): what the stand-alone image has (Chromium and the
# Noto fonts come from the base stage), plus a git with PCRE (git grep -P), zstd, rsync and the like (the build fetches the work tree
# from S3 with the base stage's aws CLI), and what a rootless dockerd needs (the daemon, containerd, runc, the rootless helpers, the
# network tools and a subuid range). It stops before the repository
# is copied in: the work tree is mounted or copied by the CI steps. No USER, so root can mount tmpfs, and the
# unprivileged user of the base stage (switchboard, uid 1000) is the one that runs the steps.
FROM base AS ci
# the Docker pins written once before the first stage (the base stage fetches the same tarball)
ARG DOCKER_VERSION
ARG DOCKER_SHA256
ARG DOCKER_SHA256_X86_64
ARG DOCKER_ROOTLESS_SHA256
ARG DOCKER_ROOTLESS_SHA256_X86_64
RUN dnf install -y -q git-core zstd rsync procps-ng file diffutils iptables-nft iproute shadow-utils util-linux && dnf clean all
# dockerd and the rest of the static tarball (the base stage keeps only the client), and docker-rootless-extras (dockerd-rootless.sh,
# rootlesskit); newuidmap and newgidmap come from shadow-utils, and the user gets a subuid/subgid range for the daemon's user namespace
RUN set -eu; \
  case "$(uname -m)" in \
    x86_64) CPU=x86_64; DOCKER_SHA="$DOCKER_SHA256_X86_64"; ROOTLESS_SHA="$DOCKER_ROOTLESS_SHA256_X86_64" ;; \
    aarch64) CPU=aarch64; DOCKER_SHA="$DOCKER_SHA256"; ROOTLESS_SHA="$DOCKER_ROOTLESS_SHA256" ;; \
    *) echo "unsupported CPU: $(uname -m)" >&2; exit 1 ;; \
  esac; \
  fetch() { curl -fsSL -o "$3" "$1" && echo "$2  $3" | sha256sum -c --quiet -; }; \
  DL="$(mktemp -d)"; \
  fetch "https://download.docker.com/linux/static/stable/$CPU/docker-$DOCKER_VERSION.tgz" "$DOCKER_SHA" "$DL/docker.tgz"; \
  tar --no-same-owner -xzf "$DL/docker.tgz" -C /usr/local/bin --strip-components=1 docker; \
  fetch "https://download.docker.com/linux/static/stable/$CPU/docker-rootless-extras-$DOCKER_VERSION.tgz" "$ROOTLESS_SHA" "$DL/rootless.tgz"; \
  tar --no-same-owner -xzf "$DL/rootless.tgz" -C /usr/local/bin --strip-components=1 docker-rootless-extras; \
  rm -rf "$DL"; \
  for f in /etc/subuid /etc/subgid; do grep -q '^switchboard:' "$f" || echo 'switchboard:100000:65536' >> "$f"; done
# --no-index: the build is not in a repository, where git grep stops with 128 before it looks at -P
RUN git grep --no-index -P x </dev/null; [ $? -ne 128 ]
# each name and each file on its own (`command -v a b` and `grep -q x f g` pass when any one of them does)
RUN set -e; dockerd --version; runc --version; iptables --version; \
  for c in dockerd-rootless.sh rootlesskit setpriv unshare ip newuidmap newgidmap; do command -v "$c" >/dev/null || { echo "missing: $c" >&2; exit 1; }; done; \
  for f in /etc/subuid /etc/subgid; do grep -q '^switchboard:' "$f" || { echo "no range in $f" >&2; exit 1; }; done

# the stand-alone image, the last stage and so the one `docker build` makes without --target
FROM base AS stand-alone

# the tree the image was built from, at a read-only place (root's). The daemon does not run from it: the entrypoint
# bundles sb-rescue from it and reads where releases come from, and the running version is built in the sb-home volume
# (which builds its own web UI). Installed, because container/e2e.sh starts a fake daemon from this tree.
COPY . /opt/switchboard
WORKDIR /opt/switchboard
RUN bun install --frozen-lockfile

USER switchboard
WORKDIR /home/switchboard

# sb-rescue and its daemon on the machine's 127.0.0.1 only, no relay (host network; container/entrypoint.sh); started by container/up.sh
ENTRYPOINT ["bash", "/opt/switchboard/container/entrypoint.sh"]
