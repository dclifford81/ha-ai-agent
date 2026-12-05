# Development

## Build

From the repository root:

    docker build \
      --build-arg BUILD_VERSION=dev \
      --build-arg BUILD_ARCH=amd64 \
      -t local/ha_ai_agent \
      ./ha_ai_agent

For a local browser session, run a disposable container and allow direct access only on loopback:

    mkdir -p /tmp/ha-agent-config
    docker run --rm \
      -p 127.0.0.1:7680:7680 \
      -e ALLOW_DIRECT_ACCESS=1 \
      -e OPENROUTER_API_KEY \
      -v /tmp/ha-agent-config:/config \
      local/ha_ai_agent

Set OPENROUTER_API_KEY in your shell before starting the container. Do not commit API keys or Home Assistant configuration data.

The Home Assistant add-on uses ingress, loads its key from the add-on Configuration tab, and keeps direct access disabled.