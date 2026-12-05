FROM ghcr.io/home-assistant/base:3.24

RUN apk upgrade --no-cache \
    && apk add --no-cache nodejs npm bash curl jq git ca-certificates

ENV npm_config_cache=/tmp/npm-cache
ARG BUILD_ARCH
ARG TARGETARCH

RUN set -eu; \
    ADDON_ARCH="$BUILD_ARCH"; \
    if [ -z "$ADDON_ARCH" ]; then ADDON_ARCH="$TARGETARCH"; fi; \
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
    HA_VERSION="$(curl -fsSL https://api.github.com/repos/home-assistant/cli/releases/latest | jq -r '.tag_name')"; \
    test -n "$HA_VERSION"; \
    curl -fsSL -o /usr/bin/ha "https://github.com/home-assistant/cli/releases/download/$HA_VERSION/ha_$HA_ARCH"; \
    chmod +x /usr/bin/ha

WORKDIR /config

COPY image-service/ /opt/image-service/
RUN cd /opt/image-service \
    && npm install --omit=dev --no-package-lock \
    && npm cache clean --force

COPY run.sh /run.sh
RUN chmod +x /run.sh /opt/image-service/server.mjs

ARG BUILD_VERSION=dev
LABEL org.opencontainers.image.title="Home Assistant AI Agent" \
    org.opencontainers.image.description="OpenRouter powered assistant for Home Assistant configuration" \
    org.opencontainers.image.licenses="MIT" \
    org.opencontainers.image.version="$BUILD_VERSION"

CMD ["/run.sh"]