# clawbot-codex-gateway

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white)](#installation)
[![Codex Desktop](https://img.shields.io/badge/Codex-Desktop%20App%20Server-111111)](#how-it-works)
[![Windows Verified](https://img.shields.io/badge/Windows-verified-2563eb?logo=windows&logoColor=white)](#platform-status)
[![License: MIT](https://img.shields.io/badge/License-MIT-16a34a.svg)](LICENSE)

**Connect WeChat to Codex Desktop, with support for multiple WeChat accounts.**

[简体中文](README.md) | English

`clawbot-codex-gateway` is a lightweight local gateway that forwards ClawBot/iLink WeChat messages to Codex Desktop and sends Codex replies back to WeChat.

It is not a new chat system, a memory layer, a model provider, or a scheduling platform. Its job is intentionally narrow: make local Codex available from WeChat while keeping each WeChat account bound to its own long-lived Codex thread.

## What It Solves

- Use Codex Desktop from WeChat without opening the terminal every time.
- Keep one persistent Codex thread per ClawBot WeChat account.
- Connect multiple WeChat accounts through one local gateway process.
- Keep the gateway small: login, routing, status, and configuration only.
- Turn a personal or dedicated WeChat account into a mobile entry point for local Codex.

## Highlights

- Single user command: `clawgw`.
- Terminal QR-code login for ClawBot/iLink.
- Hidden background runtime after login.
- Mandatory Codex MCP bootstrap: when Codex Desktop starts and loads MCP servers, it starts the local gateway.
- Automatic selection of the best available model and reasoning effort.
- No WeChat slash-command interception: `/help`, `/status`, `/model`, and similar text are passed to Codex as normal messages.
- One long-lived Codex thread per WeChat account; normal chat does not create new threads.
- Built around Codex App Server, with support for stop, active-turn steering, and thread-level automation tools.

## How It Works

```text
WeChat user
  -> ClawBot/iLink
  -> local clawbot-codex-gateway
  -> local Codex App Server
  -> the long-lived Codex thread bound to that WeChat account
  -> gateway sends the Codex reply back to WeChat
```

The gateway stores a small amount of local state:

- logged-in ClawBot/iLink accounts;
- the Codex thread bound to each WeChat account;
- the latest usable WeChat `context_token`;
- delivery state used to avoid duplicate replies.

## Installation

Requirements:

- Node.js `>= 22.5.0`
- Codex Desktop / Codex CLI installed and signed in
- A usable ClawBot/iLink WeChat account

Run from source:

```bash
npm install
npm run build
node dist/index.js
```

After npm publish:

```bash
npm install -g clawbot-codex-gateway
clawgw
```

Install from GitHub:

```bash
npm install -g user/repo
clawgw
```

## Quick Start

Run:

```bash
clawgw
```

Then use the local menu to:

1. scan or refresh WeChat login;
2. check gateway status;
3. configure model, reasoning effort, and permission mode.

After login, send a message to the bound ClawBot WeChat account. The gateway forwards it to the account's long-lived Codex thread and sends Codex replies back to WeChat.

## WeChat Behavior

- There are no gateway commands inside WeChat.
- Slash-prefixed text such as `/help`, `/status`, and `/model` is not intercepted by the gateway.
- If a Codex task is already running, later WeChat messages first try to steer the active task.
- If steering is unavailable, the message is queued as additional context and processed after the current task finishes.
- Only exact messages `stop`, `cancel`, `停止`, or `取消` stop the current task.
- A normal sentence such as "please do not stop" does not trigger stop.

## Automation And Proactive Delivery

The project can expose automation tools inside the bound Codex thread, but there is an important boundary:

- `context_token` is issued by the ClawBot/iLink WeChat side.
- The gateway cannot forge, renew, or proactively refresh `context_token`.
- Normal chat is the primary stable use case.
- Long-term proactive delivery, such as weekly news summaries or daily reminders, depends on a recent usable WeChat `context_token`.
- If an automation result cannot be sent immediately, the gateway keeps a pending backfill result.
- If multiple pending results exist for the same WeChat account, only the latest one is kept to avoid flooding the user with stale messages.
- For repeated automation runs, the newer scheduled run wins; late older results are ignored.

In short: this is best understood as a local Codex entry point inside WeChat. Long-term proactive delivery can work, but it is not the same as an official WeChat push channel.

## Local State And Privacy

Local state is stored outside the repository:

- Windows: `%APPDATA%\clawbot-codex-gateway`
- macOS: `~/Library/Application Support/clawbot-codex-gateway`
- Linux: `~/.config/clawbot-codex-gateway`

Important files include:

- `config.json`: gateway configuration.
- `accounts.json`: ClawBot/iLink account tokens.
- `sessions.json`: WeChat account to Codex thread bindings.
- `context-tokens.json`: latest usable WeChat reply credentials.
- `delivery-state.json`: reply dedupe and automation backfill state.
- `logs/gateway.jsonl`: runtime logs.

Do not commit local state files to GitHub.

## Platform Status

- Windows: local menu, QR login, hidden background runtime, MCP bootstrap, App Server runner, and tests have been verified locally.
- macOS/Linux: code paths are present, but real-machine smoke tests are still needed before claiming full support.

## Development

```bash
npm install
npm run build
npm test
npm run check
```

Useful local commands:

```bash
node dist/index.js
node dist/index.js __doctor
node dist/index.js __run
node dist/index.js __mcp
```

Troubleshooting switches:

```bash
CLAWGW_THREAD_MCP_ENABLED=0 node dist/index.js __run
CLAWGW_APP_SERVER_STREAMING_DELIVERY=0 node dist/index.js __run
```

## Current Boundaries

- This is a local project, not a hosted cloud service.
- Users need their own working Codex environment.
- Users need a usable ClawBot/iLink account.
- Proactive automation delivery is limited by WeChat-side `context_token` availability.
- Codex App Server and Desktop automation integration are relatively new surfaces and may require updates as Codex evolves.

## License

MIT
