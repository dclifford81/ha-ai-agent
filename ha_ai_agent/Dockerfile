FROM ghcr.io/home-assistant/base:3.24

RUN apk upgrade --no-cache \
    && apk add --no-cache nodejs npm bash curl jq git ca-certificates

ENV npm_config_cache=/tmp/npm-cache
ARG BUILD_ARCH
ARG TARGETARCH
ARG HA_CLI_VERSION=6.1.1

# Pin the CLI release instead of querying GitHub's rate-limited /releases/latest API.
RUN set -eu; \
    ADDON_ARCH="${BUILD_ARCH:-}"; \
    if [ -z "$ADDON_ARCH" ]; then ADDON_ARCH="${TARGETARCH:-}"; fi; \
    if [ -z "$ADDON_ARCH" ]; then \
        case "$(uname -m)" in \
            x86_64) ADDON_ARCH=amd64 ;; \
            aarch64|arm64) ADDON_ARCH=aarch64 ;; \
        esac; \
    fi; \
    case "$ADDON_ARCH" in \
        amd64) HA_ARCH=amd64 ;; \
        aarch64|arm64) HA_ARCH=aarch64 ;; \
        *) echo "Unsupported architecture: $ADDON_ARCH" >&2; exit 1 ;; \
    esac; \
    echo "Downloading Home Assistant CLI ${HA_CLI_VERSION:-6.1.1} for ${HA_ARCH}"; \
    curl -fsSL --retry 3 --retry-delay 2 \
        -o /usr/bin/ha \
        "https://github.com/home-assistant/cli/releases/download/${HA_CLI_VERSION:-6.1.1}/ha_${HA_ARCH}"; \
    test -s /usr/bin/ha; \
    chmod +x /usr/bin/ha

WORKDIR /config

COPY image-service/ /opt/image-service/
RUN cd /opt/image-service \
    && npm install --omit=dev --no-package-lock \
    && npm cache clean --force

# Agent Skills from homeassistant-ai/skills (MIT licensed, agentskills.io standard). Fetched
# at build time so the guidance stays current rather than frozen at whatever shipped. This
# is deliberately non-fatal: Hestia works without it, and the Home Assistant MCP server
# serves the same material.
RUN set -eu; \
    mkdir -p /opt/image-service/skills; \
    ( curl -fsSL --max-time 180 -o /tmp/skills.tar.gz \
        "https://codeload.github.com/homeassistant-ai/skills/tar.gz/refs/heads/main" \
      && tar -xzf /tmp/skills.tar.gz -C /tmp skills-main/skills \
      && cp -r /tmp/skills-main/skills/. /opt/image-service/skills/ \
      && curl -fsSL --max-time 60 -o /opt/image-service/skills/home-assistant-best-practices/LICENSE \
           "https://raw.githubusercontent.com/homeassistant-ai/skills/main/LICENSE" \
      && rm -rf /tmp/skills.tar.gz /tmp/skills-main ) \
    || echo "WARN: homeassistant-ai/skills unavailable, continuing without it"

COPY run.sh /run.sh
RUN chmod +x /run.sh /opt/image-service/server.mjs

ARG BUILD_VERSION=dev
LABEL org.opencontainers.image.title="Hestia" \
    org.opencontainers.image.description="OpenRouter powered chat agent for Home Assistant, with MCP server support" \
    org.opencontainers.image.licenses="MIT" \
    org.opencontainers.image.version="$BUILD_VERSION"

CMD ["/run.sh"]