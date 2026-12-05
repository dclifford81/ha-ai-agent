#!/usr/bin/with-contenv bashio
set -euo pipefail

mkdir -p /data/home /data/uploads
export HOME=/data/home
export ADDON_VERSION="$(bashio::addon.version)"
export OPENROUTER_API_KEY="$(bashio::config 'openrouter_api_key')"
export OPENROUTER_BASE_URL="$(bashio::config 'openrouter_base_url')"
export OPENROUTER_MODEL="$(bashio::config 'openrouter_model')"
export AUTO_APPROVE="$(bashio::config 'auto_approve' 'false')"
# mcp_servers is a list option. Read it out of the add-on options JSON so the value
# does not depend on how bashio::config happens to render lists.
MCP_SERVERS_JSON="$(bashio::addon.options 2>/dev/null | jq -c '.mcp_servers // []' 2>/dev/null || echo '')"
if [ -z "${MCP_SERVERS_JSON}" ] || [ "${MCP_SERVERS_JSON}" = "null" ]; then
    MCP_SERVERS_JSON="$(bashio::config 'mcp_servers' '[]')"
fi
export MCP_SERVERS="${MCP_SERVERS_JSON}"
export AGENT_CONFIG_ROOT=/config
export UPLOAD_DIR=/data/uploads

exec node /opt/image-service/server.mjs