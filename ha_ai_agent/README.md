# Home Assistant AI Agent

A standalone Home Assistant app with a custom agent powered by OpenRouter. Choose a tool-capable model in the panel to inspect Home Assistant configuration, validate it, and propose changes.

## Features

- Lists OpenRouter models that support tool calls, with search and a remembered selection.
- Reads non-sensitive text files under /config and uploaded text files.
- Checks Home Assistant configuration with ha core check.
- Shows the exact file write or shell command and waits for your approval before running it.
- Keeps the OpenRouter key on the app server.

Prompts, selected files and tool results are sent to the model provider through OpenRouter. The conversation currently lives in the browser tab and is not saved by the app.

## Install locally

On Home Assistant OS, access the local apps folder through Samba share or Terminal & SSH. Copy this app folder to /local_apps/ha_ai_agent. In Home Assistant, open Settings → Apps → Install app, choose ⋮ → Check for updates, then install Home Assistant AI Agent from Local apps.

## Setup

1. Open the app's Configuration tab.
2. Set openrouter_api_key.
3. Optionally set openrouter_model to your preferred starting model.
4. Save, start the app, and open Home Assistant AI Agent from the sidebar.
5. Choose any listed model that supports tool calls.

Create or manage an OpenRouter key at [openrouter.ai/keys](https://openrouter.ai/keys).

## Agent tools

- list_files and read_file inspect /config and uploaded text files.
- check_ha_config runs Home Assistant's configuration check.
- write_file creates or replaces a file under /config, after approval.
- run_command runs a shell command from /config, after approval.

File reads exclude sensitive paths and files. Writes are limited to non-sensitive files under /config. Uploaded files are stored in /data/uploads; text reads are limited to 256 KB.

## Security

The app is available through Home Assistant ingress and is marked admin-only. Direct access is disabled unless ALLOW_DIRECT_ACCESS=1 is set for local development.

Approved shell commands run as root in the app container with the mapped /config folder and app API access. Review every command and file change before approving it. The server removes the OpenRouter key from command environments. Treat prompts and files sent to the selected OpenRouter model as data leaving your Home Assistant host.

## License

MIT. See [LICENSE](../LICENSE).