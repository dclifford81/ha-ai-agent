# Documentation

## Install and set up

On Home Assistant OS, access the local apps folder through Samba share or Terminal & SSH. Copy this app folder into /local_apps/ha_ai_agent. In Home Assistant, open Settings → Apps → Install app, select ⋮ → Check for updates, and install Home Assistant AI Agent from Local apps.

Set openrouter_api_key in the Configuration tab, then start the app. The optional openrouter_model value sets the starting model. The picker remembers its previous selection in the browser.

## Configuration

- openrouter_api_key: required. The server uses it for model discovery and chat.
- openrouter_base_url: defaults to https://openrouter.ai/api.
- openrouter_model: optional starting model ID.

## Data flow

The browser sends prompts and requested tool results to this app. The app sends the conversation to OpenRouter using the configured key. Uploaded files stay under /data/uploads; only a file the model asks to read is returned to the conversation.

## Tool approvals

Reading files and checking the HA configuration do not prompt for approval. Before a write_file or run_command action, the interface displays the exact arguments. Approving permits that one action. Declining returns a refusal to the model.

### Auto-approve

The `auto_approve` option turns those prompts off. While it is on, write_file, run_command and MCP tool calls run immediately with no confirmation, and the chat shows a warning banner. Leave it off (the default) unless you accept that the agent can change files under /config and run shell commands in the app container as root without asking. Change it in the app Configuration tab and restart the app.

Shell commands run from /config in the app container. The app key is removed from their environment. The Supervisor token is also removed except while running the built-in Home Assistant configuration check.

## Prompt queueing

While the agent is replying, the message box stays open. Anything you send then is queued instead of being dropped, listed above the composer, and sent automatically one at a time in order once the current reply finishes. Each queued prompt has an x to remove it before it runs. The queue lives in the page, so a reload clears it, and the agent stops draining it if a request fails so the rest are not lost to a broken model.

## Local development

Build from the repository root:

    docker build \
      --build-arg BUILD_VERSION=dev \
      --build-arg BUILD_ARCH=amd64 \
      -t local/ha-ai-agent \
      ./ha_ai_agent

For local browser access, set ALLOW_DIRECT_ACCESS=1 and mount a disposable Home Assistant configuration directory at /config. Never publish the development port to an untrusted network.

For detailed local installation guidance, see [Home Assistant's first app guide](https://contributors.home-assistant.io/apps/first-app/).

## License

MIT. See [LICENSE](../LICENSE).