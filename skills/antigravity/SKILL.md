---
name: antigravity
description: "Manage the Google Antigravity (agy) provider, BB server relay, multi-account quota pool, 5-hour/weekly usage, and PreToolUse hooks."
---

# Antigravity provider & Account Pool

This plugin registers the `antigravity` agent provider (`agy acp`), routes `CLOUD_CODE_URL` traffic through the BB server so client machines do not need a local VPN, rotates across multiple Google accounts when 5-hour or weekly quotas fill up, supports thread tip forking (`session/fork`), manual and automatic `/compact`, native `ask_question` forms, a live `/swarm` board tab, CLI `Install` / `agy update` actions, and keeps turns open across background commands and subagents.

## Account Pool & Relay CLI (`bb antigravity ...`)

- `bb antigravity status [--machine <id-or-name>] [--no-usage] [--json]` — inspects Server Relay state, pooled accounts, `agy` installation on the target machine, and `~/.gemini/config/hooks.json`.
- `bb antigravity account add [--label <text>] [--priority <n>] [--json]` — starts a Google OAuth PKCE session on the BB server and prints the browser URL and `sessionId`.
- `printf '%s\n' '<URL_OR_CODE>' | bb antigravity account login-complete --session <id> --code-stdin [--json]` — completes sign-in (pipe via `--code-stdin` so authorization codes never appear in process arguments), fetches email, `cloudaicompanionProject`, tier, and live 5h/weekly quotas, and stores tokens in `0600` server secret storage.
- `bb antigravity account login <id> [--json]` — re-authenticates an existing pooled account in place while keeping its ID, priority, and session pins.
- `bb antigravity account list [--refresh] [--json]` — lists pooled accounts in priority order with Gemini and Claude/GPT 5-hour and weekly utilization.
- `bb antigravity account refresh [<id>] [--json]` — refreshes OAuth tokens and live quota snapshots for one or all accounts.
- `bb antigravity account enable <id>` / `disable <id>` / `priority <id> <n>` / `remove <id>` — manage pool routing order and state.
- `bb antigravity token rotate [--machine <id-or-name>] [--json]` — rotates a machine's relay authentication token with a 10-minute grace window.
- `bb antigravity usage [--machine <id-or-name>] [--json]` — shows pooled quota windows (or local machine `agy -p "/usage"` when the pool is empty).
- `bb antigravity hooks install [--machine <id-or-name>] [--force] [--json]` and `bb antigravity hooks remove` — manage `~/.gemini/config/hooks.json`.

## How routing works

- With **0 accounts in the pool** and `serverRelayEnabled = true` (default), the plugin acts as a transparent **Server Relay**: `agy` uses the machine's local `agy acp --login` token, while all `/v1internal:*` traffic exits from the BB server's IP.
- With **1 or more enabled accounts in the pool** and `poolRoutingEnabled = true` (default), the BB server rewrites `Authorization: Bearer ...` and `body.project` to the selected pooled account, pins active conversations for 30 minutes to preserve prompt cache, switches new conversations past `switchThresholdPercent` (default `90%`), and automatically fails over to the next account on HTTP `429` or `5xx`.
