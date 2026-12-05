#!/usr/bin/with-contenv bashio
set -euo pipefail

mkdir -p /data/home /data/uploads
export HOME=/data/home
export ADDON_VERSION="$(bashio::addon.version)"
export OPENROUTER_API_KEY="$(bashio::config 'openrouter_api_key')"
export OPENROUTER_BASE_URL="$(bashio::config 'openrouter_base_url')"
export OPENROUTER_MODEL="$(bashio::config 'openrouter_model')"
export AUTO_APPROVE="$(bashio::config 'auto_approve' 'false')"
export MCP_SERVERS="$(bashio::config 'mcp_servers' '[]')"
export AGENT_CONFIG_ROOT=/config
export UPLOAD_DIR=/data/uploads

exec node /opt/image-service/server.mjs