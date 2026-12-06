# Documentation

## Install and set up

On Home Assistant OS, access the local apps folder through Samba share or Terminal & SSH. Copy this app folder into /local_apps/ha_ai_agent. In Home Assistant, open Settings → Apps → Install app, select ⋮ → Check for updates, and install Hestia from Local apps.

Set openrouter_api_key in the Configuration tab, then start the app. The optional openrouter_model value sets the starting model. The picker remembers its previous selection in the browser.

## Configuration

- openrouter_api_key: required. The server uses it for model discovery and chat.
- openrouter_base_url: defaults to https://openrouter.ai/api.
- openrouter_model: optional starting model ID.
- auto_approve: run file writes, shell commands and MCP tools without asking. Off by default.
- mcp_servers: the MCP servers to connect to. See below.

## MCP servers

Each entry in `mcp_servers` is one server. A plain URL covers most cases - a Home Assistant webhook, for example:

```json
["http://192.168.1.180:8123/api/webhook/mcp_your_webhook_id"]
```

A server that needs its own Authorization header takes the object form instead:

```json
[
  "http://192.168.1.180:8123/api/webhook/mcp_your_webhook_id",
  {"url": "http://192.168.1.180:8123/api/mcp", "headers": {"Authorization": "Bearer YOUR_LONG_LIVED_TOKEN"}}
]
```

Both forms can be mixed in one list. Headers are sent only to the server they were configured on, never to the others.

### Home Assistant's built-in MCP endpoint

Home Assistant has its own MCP server at `/api/mcp` (Settings → System → AI). It is POST-only and needs a token on every request.

To connect it, create a long-lived access token: in Home Assistant open your profile, then **Security**, then **Long-lived access tokens** → **Create token**. Copy it immediately - Home Assistant never shows it again.

OAuth is the other supported path, but Home Assistant advertises no dynamic client registration endpoint, so a client must support Client ID Metadata Documents to use it. On a local network the token is far simpler.

What it gives you: device control for exposed entities, plus an administrator set that can read all entities, logs, history, automations, scripts and scenes and perform any action.

**What it does not give you:** tools for creating or editing automations, scripts or dashboards. The community `ha-mcp` server provides those, which is why Hestia's automation work needs it rather than this one.

The token stays on the server. It is never sent to the browser, and `/api/agent/status` reports only the header names:

```json
"mcp": { "configured": 2, "servers": [
  {"url": ".../api/webhook/mcp_...", "headers": []},
  {"url": ".../api/mcp", "headers": ["Authorization"]}
] }
```

## Data flow

The browser sends prompts and requested tool results to this app. The app sends the conversation to OpenRouter using the configured key. Uploaded files stay under /data/uploads; only a file the model asks to read is returned to the conversation.

## Choosing a model

Only models that advertise tool calling are listed, because a model that cannot call tools cannot do anything here. Tool support alone is not enough though - a weak model will invent trigger names, ignore an error it was just given, and repeat a call it has already made. Those are model problems, not app problems, and no amount of prompt text fully fixes them.

The model dropdown marks the ones that hold up at multi-step tool use with a star. New chats default to a starred free model. Free models that are not starred still work, and the hint under the dropdown says so; if one starts looping or ignoring instructions, switch to a starred model.

The list is split into a **Free** group and a **Paid** group, each sorted alphabetically, and every model shows its price beside its name:

```
[Free (12)]
  ★ NVIDIA Nemotron 3 Ultra — free — nvidia/nemotron-3-ultra-550b-a55b:free
[Paid (350)]
  GPT-6 Luna — $0.10/$0.50 per M — openai/gpt-6-luna
```

OpenRouter quotes prices per token, which is unreadable in a list, so they are shown per million here: the first figure is input, the second output. Unchecking **Free** or **Paid** above the picker hides that whole group, heading included.

Current starred free models (matched by family, since OpenRouter retires free ids often):

| Model | Why |
| --- | --- |
| NVIDIA Nemotron 3 Ultra | 550B MoE built for reasoning and orchestration; the strongest free option for tool-heavy work |
| Particle-1 | Post-trained for agentic work: terminal workflows, codebase changes, multi-step tool use |
| NVIDIA Nemotron 3.5 Super VL | Same family, and also accepts images, documents and screenshots |
| Google Gemma 4 31B / 26B | Reliable instruction following and a 256K context |
| Recursive Flint | Small but built specifically for coding agents and multi-turn tool use |

Deliberately not starred: `openrouter/free` (picks a model at random per request, so behaviour is inconsistent), stealth and preview models (they get withdrawn without notice), and very small models that cannot plan reliably.

Paid models are listed too and are usually better. If the free models keep looping, switching to a strong paid model is the single biggest improvement available - larger than any setting in this app.

### What the app does to compensate

Because free models are both weaker and rate limited, the app carries some of the load itself:

- **Falls back to another free model.** A request is tried against the chosen model, then against other free tool-capable models, up to three. A model that just failed goes on a 90-second cooldown, so the next request goes straight to one that is working. The chat says so when this happens, so a fallback is never silent. Paid models are never used as a fallback - the cost stays at zero.
- **Knows which failures are worth retrying.** A 429 or 5xx is transient, so another model may well do better. A 400, a bad request, or a conversation that has outgrown the model's context fails the same way everywhere, so those stop at once rather than burning the other candidates.
- **Bounds the whole thing.** The server gives up after three minutes and the browser after 200 seconds, so a hanging provider cannot leave the interface on "Working" indefinitely.
- **Truncates and dedupes tool results**, so an MCP server that re-sends the same 80 KB reference on every call does not crowd out the actual task.
- **Refuses to replay a failed call.** An identical tool call that has already failed twice is not run again; the model is told why instead.
- **Stops a stuck turn.** Five rounds in a row where every tool call failed ends the turn with an explanation rather than burning the budget.
- **Enforces what no model can bypass**: approval gating, the /config path restriction, and the sensitive-file blocklist.

## Tool approvals

Reading files and checking the HA configuration do not prompt for approval. Before a write_file or run_command action, the interface displays the exact arguments. Approving permits that one action. Declining returns a refusal to the model.

### Auto-approve

The `auto_approve` option turns those prompts off. While it is on, write_file, run_command and MCP tool calls run immediately with no confirmation, and the chat shows a warning banner. Leave it off (the default) unless you accept that the agent can change files under /config and run shell commands in the app container as root without asking. Change it in the app Configuration tab and restart the app.

Shell commands run from /config in the app container. The app key is removed from their environment. The Supervisor token is also removed except while running the built-in Home Assistant configuration check.

## House rules

The app ships with built-in house rules in its system prompt, so a fresh install already behaves without any setup. They cover the failures that actually happened in practice: never guessing a trigger, condition or action name (look it up first); reading an error and correcting the named path instead of resending the same payload; stopping once a write reports success; preferring the Home Assistant API over hand-edited YAML; never touching `.storage`, secrets or credentials; only claiming what a tool result confirms; and never going quiet mid-task.

To add your own, create `/config/hestia_rules.md` with plain Markdown:

```markdown
- Never change anything in the kitchen without asking first.
- Automations must be created disabled, so I can review them before they run.
- Always give lights a 2-second transition unless I say otherwise.
- Call me Dave.
```

Your rules are appended to the system prompt and explicitly marked as taking priority over the built-in ones. The file is read on every request, so edits take effect immediately - no restart and no rebuild. It is capped at 16 KB, and a missing or unreadable file is simply ignored.

Check `Settings → Apps → Hestia → Open Web UI`, then `/api/agent/status`, to confirm your rules are being picked up:

```json
"rules": { "file": "/config/hestia_rules.md", "custom": true, "builtin": true }
```

`custom` turns true once the file is found and non-empty.

### Limits of instructions

Rules in a prompt are advice, not a guarantee - a weaker model may still ignore them. The app also enforces a few things in code, where no model behaviour can bypass them: an identical tool call that has already failed twice is not run again, and a turn stops early after five rounds in a row where every tool call failed. Approval gating, the `/config` path restriction and the sensitive-file blocklist are enforced the same way.

## Skills

Skills are how the agent gets deep Home Assistant knowledge without carrying it on every request. Only each skill's name and one-line description sit in the system prompt; the full text is loaded with the `read_skill` tool when a task actually matches. The whole index costs about 83 tokens.

### The bundled skill

Hestia ships [homeassistant-ai/skills](https://github.com/homeassistant-ai/skills) (MIT), the canonical Home Assistant best-practices pack used across the agent ecosystem. It is a decision workflow and anti-pattern table in `SKILL.md`, backed by 15 reference files loaded on demand - triggers and conditions, helper selection, template guidelines, dashboards, safe refactoring, backups, AppDaemon. About 330 KB in total, none of which sits in your prompt until it is needed.

It is fetched at build time rather than vendored, so it tracks upstream. If the fetch fails the build still succeeds and Hestia simply runs without it.

### The built-in skills

Three smaller ones ship in the image alongside it:

| Skill | Covers |
| --- | --- |
| Home Assistant automations | Triggers, conditions, actions, modes, the purpose-specific trigger syntax, and reading a rejection |
| Home Assistant helpers, scenes and scripts | Choosing between a helper, a scene and a script; template helpers |
| Home Assistant dashboards and cards | Views, card types, and safe dashboard editing |

### Adding your own

Drop a Markdown file into `/config/hestia_skills/`. Both formats work.

The simple one - a title line and a description line:

```markdown
# My house rules for naming
Description: Use when creating or renaming any entity, helper or automation in this house.

Everything goes in the guest_toilet area with a gt_ prefix.
```

The [Agent Skills standard](https://agentskills.io) - a folder holding `SKILL.md` with YAML frontmatter, plus an optional `references/` folder:

```
/config/hestia_skills/my-skill/
├── SKILL.md
└── references/
    └── details.md
```

```markdown
---
name: my-skill
description: >
  Use when doing the thing this skill is about.

  TRIGGER THIS SKILL WHEN:
  - A condition that should load it
---

The body. Point at reference files with a table, and the agent loads only the row it needs.
```

Any skill published to that standard drops straight in, including ones written for other agents.

A user skill with the same folder or filename as a shipped one replaces it. Skills are re-scanned every 30 seconds, so a new file needs no restart. A reference file must be `.md`, `.yaml` or `.yml` and must sit inside its own skill folder - a path that climbs out is refused.

## Memory

The agent can record durable facts with the `remember` tool. They go into `/config/hestia_facts.md` as a plain list and are injected into every request, so a later chat already knows your entity ids and how you like things named without rediscovering them.

It is a normal file - read it, edit it, delete lines you disagree with. It is capped at 16 KB, and the tool refuses duplicates. The agent is instructed never to record secrets or credentials there.

Check both are live at `/api/agent/status`:

```json
"skills": { "dirs": ["/config/hestia_skills", "..."], "count": 4, "names": ["Home Assistant automations", "..."] },
"facts":  { "file": "/config/hestia_facts.md", "count": 0 }
```

## Progress and intent

Every tool call carries a one-line `intent` written by the model, shown in italic under the result. That turns an opaque list of calls into something you can follow - you can see it is looking up entities before writing, rather than guessing.

On multi-step work the agent can call `write_todos`, which renders as a checklist above the tool results: filled circles for done, a half circle for the current step, empty for pending.

Both are advisory. A weak model may skip them.

## Long conversations

A conversation that grows too long degrades, and the server rejects one longer than 100 messages outright. Past 60 messages or about 120,000 characters, Hestia asks the model to compress the older turns into a brief - keeping the goal, the entity ids found and what already changed - and continues from there. You will see a note in the chat when it happens.

The cut always lands on one of your messages, so no tool result is ever left orphaned. If the summarising call fails, the turn carries on uncompacted rather than erroring.

## Saved conversations

Conversations are stored on the add-on's persistent volume, not inside one browser, so the same chats appear on every device you use.

They are filed per Home Assistant user - ingress identifies the signed-in user on each request - so two people in a house keep separate histories. The files live in `/data/sessions/<user>.json`.

| | |
| --- | --- |
| Stored on the server | The chats, and your model choice |
| Stored in the browser | Only which chat is open |
| Offline | The browser keeps a cache, used if the server cannot be reached |

Which chat is open stays per device on purpose: opening your laptop should not move your phone off the chat it is in. The model follows you, so every device is on the same one.

Chats that already existed in a browser before this feature are pushed up to the server the first time that browser loads, so nothing is lost in the move.

Limits: 200 conversations per user, 4 MB per user, and 400 messages per conversation. Past the cap the oldest conversations are dropped. A conversation is written about half a second after it changes, so a chat in progress is not lost if the browser closes.

Check it at `/api/agent/status`:

```json
"sessions": { "dir": "/data/sessions", "user": "default", "saved": 3 }
```

`user` shows which file your chats are being filed under. If it reads `default` while you are signed in to Home Assistant, ingress is not passing a user through, and everyone shares one file.

## Diagnostic ZIP

Use the download icon beside the conversation controls to export a ZIP for the open conversation. It includes the chat transcript and tool results, selected model/reasoning setting, browser and add-on runtime details, the active system instructions (including custom rules/facts), tool definitions, and recent model-request attempts with model/provider, token/cost usage, HTTP/upstream status and retry outcomes.

API keys, Supervisor tokens and configured MCP URLs/header values are not included as configuration fields. Common credential patterns and approval tokens are redacted, and uploaded files are not attached separately. Redaction is best-effort: tool results or messages can still contain sensitive Home Assistant details, so review the archive before sharing it. Recent request-attempt records are kept in memory and may be absent after an add-on restart. The ZIP is assembled in your browser; Hestia does not upload it to a third party.

## Copying a message

Every message you send and every reply has a small **Copy** button in its bottom-right corner. It appears on hover on a desktop, and is permanently faint on a touch screen. It briefly reads *Copied*.

Home Assistant ingress usually serves this app over plain HTTP on a LAN address, where the browser's clipboard API is unavailable, so the button falls back to the older selection-based copy. That works over plain HTTP; if a browser refuses it the button reads *Failed* instead of silently doing nothing.

## Credit balance

Under the message box Hestia shows what is left in your OpenRouter account, refreshed when a reply finishes.

OpenRouter splits this across two endpoints, and which one answers depends on your key:

- `/credits` returns the account-wide total purchased and used - but **only a management key** can read it. A normal key gets `403 Only management keys can perform this operation`.
- `/auth/key` works with the key you already have, and reports what **that key** has spent, plus its limit if one is set.

Hestia tries `/credits` first and falls back automatically, so you get the best answer your key allows:

```
OpenRouter: $8.11 left
OpenRouter: $2.31 used on this key
OpenRouter: $2.31 used on this key of $5.00
```

Under a dollar it turns amber. If neither endpoint answers, the line is hidden rather than showing a misleading zero. To see the true account balance, create a management key in OpenRouter and use it as `openrouter_api_key` - but note a management key can create and delete keys, so only do that if you are comfortable with it sitting on the Home Assistant box.

### What each answer cost

Under every reply Hestia shows what that turn cost, and how many tokens it used:

```
$0.0512 · 41,280 tokens
free · 5,120 tokens
```

The figure comes from OpenRouter's own usage accounting (`usage.cost` on each response) rather than being calculated from token counts here, so it is what was actually charged. A turn with tool calls is several requests, and the cost is the sum of all of them - which is why a task that takes twenty rounds shows a larger figure than a one-line question.

The line is added when the turn ends, including when it stops early, and only to the reply it belongs to.

## Continuing a stopped turn

When a turn stops before the model gives a final answer - it hit the round cap, kept repeating one call, or every tool call started failing - Hestia says so and offers a **Continue** button rather than leaving you to retype something.

Pressing it does not just resend the word "continue". It sends an instruction built from the model's own todo list:

```
Continue the task from where you left off. The previous turn stopped before you finished.

These steps from your own todo list are still open:
- Fix Branch B time bound (in_progress)
- Validate config (pending)

Do not redo the steps you already completed.
If the task is actually finished, say so plainly instead of redoing work.
```

Completed steps are left out, so a model that has already done half the work is not nudged into repeating it. If it never wrote a todo list, the instruction falls back to "pick up from the last thing you did, do not start over".

Typing `continue` by hand does the same thing, as do `carry on`, `keep going`, `resume` and `proceed` - but only when the previous turn actually stopped early. A normal question containing the word "continue" is sent untouched.

The button only appears for a turn that genuinely stopped short. A turn that ends with an answer shows nothing, because there is nothing to continue.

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