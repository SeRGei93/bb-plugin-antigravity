Run BB threads on Google Antigravity (`agy acp`) with built-in BB Server Relay routing, multi-account quota pooling, live `/swarm` board, thread forking, `/compact`, native `ask_question` cards, background-task turn holding, and 5-hour/weekly usage tracking.

## What you get

- **BB Server Relay (`CLOUD_CODE_URL`)** — tunnels all Antigravity API and SSE streaming requests from enrolled machines through your BB server (`/api/v1/plugins/antigravity/http/relay`) so client laptops and worktree hosts do not need a local VPN.
- **Multi-account quota pool, failover & Provider Retry** — add multiple Google accounts on the BB server with `bb antigravity account add` and `bb antigravity account login-complete --code-stdin`. The hub pins active sessions to keep prompt caches warm, shifts new sessions once Gemini or Claude 5h/weekly usage crosses `switchThresholdPercent`, fails over on HTTP `429`, and converts exhausted quota notices into structured `429` resets for BB Provider Retry.
- **Live `/swarm` board, tip forking, `/compact` & `ask_question`** — opens a live Swarm side-panel tab and composer status pill (`plan.json`, member roster, and `board.jsonl` feed), clones SQLite sessions for tip forking (`fork: "tip"`), surfaces manual and automatic compactions with token counts, enables native `ask_question` cards and `Max` reasoning, and lifts `<system_instructions>` into `_meta.antigravity.systemPrompt.append`.
- **Embedded background-hold proxy & subagent hooks** — runs each session in `--process-per-session` isolation, holds `end_turn` while background commands or subagents run, renders persistent `backgroundTask` banners, auto-retries mid-turn `401` and `session_busy` (`-32003`), inlines local images as base64, and wires `~/.gemini/config/hooks.json` for subagent approvals and `.claude/settings.json` `PreToolUse` guards.
- **Rich timeline cards & CLI installation** — displays `toolSummary` command titles, destructive `BypassSandbox` badges, native cards for `swarm`, `schedule`, `manage_task`, and subagents, plus built-in **Install** and **Update** (`agy update`) checks.

## Requirements

- [Google Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli) (`agy` 1.5.0+) installed on the target host (signed in once via `agy acp --login`, plus optional extra accounts added to the server pool via `bb antigravity account add`).
