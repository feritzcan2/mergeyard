# What MergeYard adds to the image that a project chose, so that a job can run
# in it. The project's own tools stay as they are.
ARG IMAGE
FROM ${IMAGE}
USER root
# Shells that start as a login shell set their own PATH and would lose this one.
RUN mkdir -p /etc/profile.d && printf 'export PATH="%s"\n' "$PATH" >/etc/profile.d/00-image-path.sh
RUN set -eu; \
    command -v apt-get >/dev/null || { echo 'MERGEYARD: The image has to be based on Debian or Ubuntu.' >&2; exit 1; }; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update -q; \
    apt-get install -yq --no-install-recommends bash ca-certificates curl git iproute2 iptables \
      openssh-client procps sudo unzip util-linux xz-utils zstd; \
    . /etc/os-release; \
    install -d -m 755 /etc/apt/keyrings; \
    arch=$(dpkg --print-architecture); \
    curl -fsSL --retry 5 https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/github.gpg; \
    chmod 644 /etc/apt/keyrings/github.gpg; \
    echo "deb [arch=$arch signed-by=/etc/apt/keyrings/github.gpg] https://cli.github.com/packages stable main" >/etc/apt/sources.list.d/github-cli.list; \
    docker=docker.io; \
    if curl -fsSL --retry 5 "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc \
      && curl -fsSL "https://download.docker.com/linux/$ID/dists/$VERSION_CODENAME/Release" -o /dev/null; then \
      chmod 644 /etc/apt/keyrings/docker.asc; \
      echo "deb [arch=$arch signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" >/etc/apt/sources.list.d/docker.list; \
      docker='docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin'; \
    fi; \
    apt-get update -q; \
    apt-get install -yq --no-install-recommends gh $docker; \
    rm -rf /var/lib/apt/lists/*
# Not `agent` or another usual name, which the image could have already.
RUN set -eu; \
    getent group docker >/dev/null || groupadd -r docker; \
    groupadd --non-unique --gid 10001 mergeyard; \
    useradd --non-unique --uid 10001 --gid mergeyard --groups docker --create-home --home-dir /home/mergeyard --shell /bin/bash mergeyard; \
    echo 'mergeyard ALL=(ALL) NOPASSWD:ALL' >/etc/sudoers.d/mergeyard; \
    install -d -o mergeyard -g mergeyard /sign-in
# The agents are for every user of the image, because the home folder is a
# volume that outlives the image. They get newer once a week. Codex starts
# other programs of its package, so the whole package is installed.
ARG WEEK
RUN set -eu; \
    echo "Week $WEEK"; \
    if ! command -v claude >/dev/null; then \
      curl -fsSL --retry 5 https://claude.ai/install.sh -o /tmp/claude.sh; \
      HOME=/tmp/claude bash /tmp/claude.sh >/dev/null; \
      install -m 755 "$(readlink -f /tmp/claude/.local/bin/claude)" /usr/local/bin/claude; \
      rm -rf /tmp/claude /tmp/claude.sh; \
    fi; \
    if ! command -v codex >/dev/null; then \
      name="codex-package-$(uname -m)-unknown-linux-musl"; \
      curl -fsSL --retry 5 "https://github.com/openai/codex/releases/latest/download/$name.tar.gz" -o /tmp/codex.tar.gz; \
      install -d -m 755 /usr/local/lib/codex; \
      tar -xzf /tmp/codex.tar.gz --no-same-owner -C /usr/local/lib/codex; \
      ln -s /usr/local/lib/codex/bin/codex /usr/local/bin/codex; \
      rm /tmp/codex.tar.gz; \
    fi
# What the project needs beside its image. A trial run names what does not exist.
ARG PACKAGES
RUN set -eu; \
    [ -n "$PACKAGES" ] || exit 0; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update -q; \
    if ! out=$(apt-get install -s --no-install-recommends $PACKAGES 2>&1); then \
      printf '%s\n' "$out"; \
      why=$(printf '%s\n' "$out" | sed -n 's/^E: //p' | tr '\n' ' '); \
      echo "MERGEYARD: The extra packages cannot be installed. $why" >&2; \
      exit 1; \
    fi; \
    apt-get install -yq --no-install-recommends $PACKAGES; \
    rm -rf /var/lib/apt/lists/*
# What packages cannot bring. The file is empty without a script.
COPY setup /usr/local/lib/mergeyard/setup
RUN set -eu; \
    [ -s /usr/local/lib/mergeyard/setup ] || exit 0; \
    code=0; \
    HOME=/root DEBIAN_FRONTEND=noninteractive bash -e -o pipefail /usr/local/lib/mergeyard/setup </dev/null || code=$?; \
    [ "$code" = 0 ] || { echo "MERGEYARD: The setup script ended with status $code. Its output says why." >&2; exit 1; }; \
    rm -rf /var/lib/apt/lists/*
ENV HOME=/home/mergeyard USER=mergeyard SHELL=/bin/bash CLAUDE_CONFIG_DIR=/sign-in/claude CODEX_HOME=/sign-in/codex
WORKDIR /home/mergeyard
COPY --chmod=755 start /usr/local/lib/mergeyard/start
COPY --chmod=755 mergeyard /usr/local/bin/mergeyard
RUN mergeyard version >/dev/null || { echo 'MERGEYARD: The image is too old. Use one based on Debian 12, Ubuntu 22.04 or a later version.' >&2; exit 1; }
ENTRYPOINT ["/bin/sh", "/usr/local/lib/mergeyard/start"]
