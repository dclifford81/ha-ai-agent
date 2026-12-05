# Handoff: Home Assistant AI Agent add-on

This document lets a new AI assistant pick up exactly where we left off.

## What this project is

A custom Home Assistant add-on ("app") called **Home Assistant AI Agent**. It is a
standalone OpenRouter-powered chat agent with a custom web UI, served through Home
Assistant ingress. It can inspect `/config`, validate HA config, and write files /
run shell commands after user approval. It also supports plugging in MCP servers.

- **Local repo root:** `C:\Users\dclif\AppData\Roaming\Kilo Desktop\chats\session-ng8lHo\ha-agent`
  (NOTE: the Kilo workspace primary folder is the OLD path `...\session-ng8lHo\claude-code-ha`
  which no longer exists — the repo was moved to `ha-agent`. Some tools fail unless you
  pass `workdir` explicitly. Use the `ha-agent` path.)
- **GitHub (private):** `https://github.com/dclifford81/ha-ai-agent`
- **Current version:** `1.1.2` (in `ha_ai_agent/config.yaml`)
- **Git remote:** `origin` -> the GitHub URL above, branch `main`

## Repo layout

```
ha-agent/
  repository.yaml              # HA add-on repository metadata (name, url, maintainer)
  README.md
  DEVELOPMENT.md
  LICENSE
  ha_ai_agent/
    config.yaml                # add-on manifest: options/schema/ingress/panel
    run.sh                     # exports config to env vars, runs node server
    Dockerfile                 # (builds image; node + bashio)
    image-service/
      server.mjs               # express server, ingress-only, static + uploads
      agent-api.mjs            # OpenRouter chat loop, tools, MCP client, approvals
      public/index.html        # the whole front-end (inline CSS + JS)
```

## Home Assistant MCP server (for the AI to talk to HA)

Configured in Kilo at `C:\Users\dclif\.config\kilo\kilo.jsonc`:

```jsonc
"mcp": {
  "homeassistant": {
    "type": "remote",
    "url": "http://homeassistant.local:8123",
    "enabled": true
  },
  "homeassistant-webhook": {
    "type": "remote",
    "url": "http://192.168.1.180:8123/api/webhook/mcp_53d585be833d025df721ce62c73ff402",
    "enabled": true
  }
}
```

The **HA MCP webhook URL** is:
`http://192.168.1.180:8123/api/webhook/mcp_53d585be833d025df721ce62c73ff402`

Use the `homeassistant-webhook_*` tools (e.g. `ha_search_tools`, `ha_manage_app`,
`ha_get_app`, `ha_config_get_automation`). The add-on is managed via `ha_manage_app`.

## Installed add-on identity

- **Installed app slug:** `1fee5f71_ha_ai_agent` (repository slug `1fee5f71`)
- **Repository URL registered in HA:** `https://github.com/dclifford81/ha-ai-agent`
- **Ingress panel:** enabled (`ingress_panel: true`), shows as "Home Assistant AI Agent"
- The OpenRouter API key is already set in the app options (do not print it).

## Deploy loop (how every change is shipped)

1. Edit files under `ha-agent/ha_ai_agent/`.
2. Bump `version:` in `ha_ai_agent/config.yaml` (e.g. `1.1.2` -> `1.1.3`).
   Supervisor only rebuilds when the version changes.
3. Commit + push (PowerShell — use `;` NOT `&&`):
   ```
   git add -A; git commit -m "msg"; git push -u origin main
   ```
   run with `workdir = C:\Users\dclif\AppData\Roaming\Kilo Desktop\chats\session-ng8lHo\ha-agent`
4. Update + restart via the HA MCP webhook (must be sequential).
   The webhook is a **standard MCP (JSON-RPC 2.0) endpoint** — do NOT post
   `{"action": "..."}` or use the bare tool name as the method. Call the
   MCP methods `tools/list` and `tools/call`:

   Webhook: `http://192.168.1.180:8123/api/webhook/mcp_53d585be833d025df721ce62c73ff402`

   a. Store-wide reload (this is what makes HA see the new version).
      `check_updates` is **store-wide and must be sent with `action` only —
      passing `slug` is rejected** (`VALIDATION_FAILED`):
      ```
      {"jsonrpc":"2.0","method":"tools/call","params":{"name":"ha_call_write_tool",
       "arguments":{"name":"ha_manage_app","arguments":{"action":"check_updates"}}},"id":1}
      ```
      Expect `changed: version_before -> version_after`.
   b. Update (rebuilds the Docker image; slow — allow 10 min):
      ```
      {"jsonrpc":"2.0","method":"tools/call","params":{"name":"ha_call_write_tool",
       "arguments":{"name":"ha_manage_app","arguments":{"action":"update","slug":"1fee5f71_ha_ai_agent"}}},"id":2}
      ```
   c. Restart:
      ```
      {"jsonrpc":"2.0","method":"tools/call","params":{"name":"ha_call_write_tool",
       "arguments":{"name":"ha_manage_app","arguments":{"action":"restart","slug":"1fee5f71_ha_ai_agent"}}},"id":3}
      ```
   d. Verify the installed version with a read tool:
      ```
      {"jsonrpc":"2.0","method":"tools/call","params":{"name":"ha_call_read_tool",
       "arguments":{"name":"ha_get_app","arguments":{"source":"installed","slug":"1fee5f71_ha_ai_agent"}}},"id":4}
      ```
      Confirm `version` and `state: started`.

   Useful discovery call: `ha_search_tools` finds tool names/schemas not in
   the short `tools/list` (the pinned list only has ~11 tools; `ha_manage_app`
   and `ha_get_app` must be reached via `ha_call_read_tool` /
   `ha_call_write_tool`).

5. User must **hard-refresh** the panel (`Ctrl+Shift+R`); the browser caches the
   old JS aggressively through ingress. On mobile, clear the WebView cache.
   `index.html` is **baked into the Docker image at build time**
   (`COPY image-service/ /opt/image-service/`), so a plain restart never picks
   up a front-end change — a version bump + `update` is always required.

### Gotchas learned the hard way

- `ha_manage_app` `add_repository`/`remove_repository` take `repository`; `install`/
  `update` take only `slug` (repository is rejected).
- For GitHub add-ons, `check_updates` is required before `update` sees a new version.
- Front-end bugs that broke the whole page this session (now fixed, don't reintroduce):
  1. `postJson` must be `async` (it uses `await`).
  2. Buttons must be declared: `newSessionButton`, `deleteSessionButton`.
  3. `crypto.randomUUID()` is NOT available in this browser context — a local
     `uuid()` helper is used instead.
  4. `await` only inside async functions / top-level modules.

## Current feature set (v1.1.2)

- **Model selector:** a native `<select>` dropdown listing all OpenRouter
  tool-capable models (`name — id (free|paid)` plus a `👁` badge for vision models).
- **Free/Paid tickboxes** above the dropdown (`#filter-free`, `#filter-paid`),
  both checked by default. Unticking one hides those options via `option.style.display`.
  (We deliberately REMOVED the text search/combobox per user request.)
- **Per-chat model memory:** each session stores `sess.model`; switching chats
  restores that chat's model.
- **Default model for NEW chats:** the Nemotron VL free vision model.
  Lookup: `models.find(m => m.supportsImage && promptPrice==0 && /nemotron.*vl/i.test(name+id))`,
  falling back to the first model if not found.
- **Chat sessions:** multiple conversations with titles, stored in `localStorage`
  under key `ha-agent-sessions`; dropdown `#session` to switch; New chat / Delete.
- **Vision handling:** backend `getModels()` adds `supportsImage` from
  OpenRouter `architecture.input_modalities`. If an image is attached to a
  non-vision model, the UI auto-switches to a vision model and warns.
- **MCP server support:** `mcp_servers` option (list of URLs). Backend
  `agent-api.mjs` implements a streamable-HTTP MCP client: `initialize` ->
  `initialized` -> `tools/list` -> `tools/call`, session id kept in
  `Mcp-Session-Id`. MCP tools are namespaced `mcp_<index>_<tool>` and require
  approval like `write_file`/`run_command`. `run.sh` exports `MCP_SERVERS`.
  Changing `mcp_servers` requires an app restart.
- **Tools exposed to the model:** `list_files`, `read_file`, `write_file`
  (approval), `run_command` (approval), `check_ha_config`, plus MCP tools.

## OPEN TASK (where we left off)

**The model row looks bad on mobile.** The `@media(max-width:680px)` rule at
`index.html` line 60 currently does:
```
.model-row{padding:10px 12px;flex-wrap:wrap}
.model-row input{width:125px}
.model-row label{display:none}
.model-row select{flex-basis:100%;order:3}
```
Problems: the Free/Paid chips and the model dropdown wrap awkwardly and the
dropdown is forced to full width with `order:3`, and the `.model-row input{width:125px}`
rule (meant for the old text input) now wrongly sizes the checkbox inputs.
Needs a mobile layout pass on the `.model-row` / `.filter-chip` / `#model` styles.

Suggested fix direction (not yet done):
- On mobile, stack: chips on one row, the model `<select>` full-width on its own row.
- Scope checkbox sizing so `.model-row input{width:125px}` doesn't hit the
  filter checkboxes (e.g. only style `#model`, and let `.filter-chip input` keep
  its 11px size).
- Consider shortening the `<option>` labels on small screens (name + type only,
  drop the long `id`), since the select truncates badly on narrow widths.

## Latest commits

```
d692dd4 Revert to select dropdown, keep free/paid filters, default new chats to Nemotron VL free
65e32a9 Add free/paid filter checkboxes to model combobox
8803bb7 Add searchable combobox model selector
e42bbe9 Add vision model detection and image compatibility checks
589d2fc Replace crypto.randomUUID with cross-browser uuid()
6021726 Declare newSessionButton/deleteSessionButton consts
8707411 Fix postJson async, restore select dropdown with filter input
...
0a7192a Initial commit: Home Assistant AI Agent
```

## Environment notes

- OS: Windows (win32), shell: PowerShell 5.1. Chain commands with `;` (no `&&`).
- The Kilo workspace primary folder is stale (`claude-code-ha`); prefer explicit
  absolute paths or the `workdir` parameter pointing at `...\session-ng8lHo\ha-agent`.
- HA is at `192.168.1.180:8123` (`homeassistant.local`).
