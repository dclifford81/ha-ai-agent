# Home Assistant AI Agent

A standalone Home Assistant app with a custom OpenRouter agent and selectable models.

The agent can inspect /config, read supported text uploads, run Home Assistant's configuration check, and propose file edits or shell commands. Every write and command waits for your approval. The OpenRouter API key stays on the app server.

## Install locally

1. On Home Assistant OS, install Samba share or Terminal & SSH to access the local apps folder.
2. Copy this repository's ha_ai_agent folder to /local_apps/ha_ai_agent on Home Assistant.
3. In Home Assistant, open Settings → Apps → Install app, then choose ⋮ → Check for updates.
4. Find Home Assistant AI Agent under Local apps, install it, set openrouter_api_key in Configuration, then start it.

Home Assistant's app guide describes access to /local_apps and the Local apps install flow: [Your first app](https://contributors.home-assistant.io/apps/first-app/).

## Publish as a custom repository

Create a new GitHub repository, push this fresh Git repository to it, then add its URL in Settings → Apps → Install app → ⋮ → Repositories. The root repository.yaml names the repository; no old repository URL or remote is configured.

Set openrouter_api_key in the app Configuration tab before starting it. The optional openrouter_model setting controls the starting model; choose any listed tool-capable model in the panel.

## Documentation

- [App documentation](ha_ai_agent/DOCS.md)
- [Changelog](ha_ai_agent/CHANGELOG.md)
- [Development guide](DEVELOPMENT.md)

## License

MIT. See [LICENSE](LICENSE).