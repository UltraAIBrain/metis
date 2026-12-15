# pi web workspace

**English** | [简体中文](README.zh-CN.md)

A standalone, dependency-free local web interface for the pi coding agent. It drives `pi --mode rpc` in your workspace and mirrors the session as a three-pane workspace: sessions on the left, transcript and run trajectory in the middle, tools on the right.

It is a single self-contained project — it does not need the pi source tree, a build step, or any npm dependencies. The only thing it expects from pi is a runnable install (`~/.pi/agent/bin/pi-launcher.js` or `pi` on `PATH`).

```
┌─────────────┬───────────────────────────────┬──────────────┐
│ 新会话       │  会话标题 · 模式 · 状态         │  开始          │
│ 会话/技能/插件│  对话 │ 轨迹                   │ 文件 终端 会话信息 │
│ 工作区 + 会话 │  流式消息 · 工具卡片 · 用量      │ 多标签工具面板  │
│             │  输入框 · 模型 · 权限 · 发送     │  环境信息      │
└─────────────┴───────────────────────────────┴──────────────┘
```

## Quick start

Prerequisites: Node.js >= 22.19 (TypeScript runs directly through type stripping) and pi installed and logged in. Run the server from (or point it at) the project you want pi to work in:

```bash
# from the directory you want to work in
node /path/to/pi-web/src/server.ts

# or from this repository (workspace defaults to the launch directory)
npm start
```

Open <http://127.0.0.1:4321>. The server keeps working in your terminal; `Ctrl+C` shuts pi down cleanly.

The workspace defaults to the directory you start the server from; set `PI_WEB_CWD` to work on another project without changing directories. By default the server resumes the most recent session for that workspace (`pi --continue`) and starts a fresh one when there is nothing to resume. Sessions, models, skills and credentials are the ones pi already knows about — run `pi` and `/login` first if you have never used pi on this machine.

No pi binary, no credentials, or just want to look around? Run the scripted demo:

```bash
node src/server.ts --demo
# or: npm run demo
```

The demo agent emits the same RPC records as a live bridge, so every view stays interactive.

## What is in the UI

**Sessions (left)** — quick actions, nav, workspace, and the JSONL sessions pi persists under `~/.pi/agent/sessions`. Relative timestamps, current session highlight, and a scope switch between "this workspace" and "all workspaces".

**对话 (transcript)** — streamed assistant output with thinking blocks, Markdown (headings, lists, tables, code with copy buttons), and one collapsible card per tool call that streams arguments and output. Each turn footer carries duration, steps, token usage and timestamp; the meta row expands into model/steps/tokens details. Every message can be copied, quoted back into the composer, cross-linked into the trajectory, or opened as raw JSON.

**轨迹 (trajectory)** — the append-only session entry log: lane ruler for input / model / tool / context, per-entry rows with type chips, search, full-text expansion, and live run metrics (duration, turns, assistant messages, tool calls).

**Composer** — multi-line input with image attachments (paste or drag), `@` workspace file completion, `/` slash commands and skills, a grouped model picker with thinking levels, and a run policy switch (完全权限 / 计划模式 / 只读模式). While a run is active, Enter queues a follow-up and the send button becomes stop.

**Right rail (tabbed tools)** — opens on the `开始` panel: 文件浏览 (Ctrl+P), 新建终端, 会话信息 and 更多工具, plus current-session counters and environment info. Opening a tool creates a tab in the rail — **文件浏览**, **终端**, **会话信息** — with an active underline, per-tab close button and a `+` button to add or switch tabs. Tabs keep their own state while you move between them:

- **文件浏览** — the single workspace-files surface, combining directory browsing and workspace search. Absolute path bar (click to copy), refresh, up-one-level, directory list with sizes, `@引用` on every row, and file previews: clicking a file opens it in its own rail tab (tab title = file name, one tab per file, re-clicking focuses the existing tab) with relative path bar, size/line count, refresh, copy path / insert to composer, and scrollable content; binary and oversized files report a clear error in the tab. The search box searches the whole workspace from a cached index and handles keyboard navigation: ↑/↓ pick a result, Enter inserts `@path` into the composer, Esc (or the clear button) returns to the directory listing. `Ctrl+P` opens this tab and focuses the search box; the directory you are browsing also becomes the terminal's working directory.
- **终端** — toolbar with shell name (`cmd.exe` / `bash`) and clear, a banner with the current directory, streamed stdout/stderr with exit codes, history via ↑/↓, locked input while a command runs (a running dot shows on the tab even when you switch away).
- **会话信息** — token/cost/context tiles, message & tool counters, cache reads/writes, and quick actions (export HTML, compact context, rename, settings).

**Extras** — light/dark themes, `Ctrl+P` files search, `Ctrl+N` new session, `Ctrl+\`` terminal tab, `Ctrl+/` focus composer, session export to HTML, context compaction, queue clearing, and prompt-template/skill discovery from `get_commands`. Deep links: `?rail=files|terminal|info` opens that tab, `?rail=none` starts collapsed.

## How it talks to pi

```
browser  ── HTTP + SSE ──►  src/server.ts  ── JSONL over stdio ──►  pi --mode rpc
```

`src/pi-bridge.ts` spawns pi, frames strict JSONL on stdout (LF only, UTF-8 decoder), correlates `response` records by command id, and forwards every other record to the hub. The hub keeps an authoritative view of the session, translates agent events into SSE messages, and re-reads `get_entries` / `get_session_stats` / `get_state` after each run settles.

SSE events: `snapshot` (full state), `agent` (raw Pi session event), `metrics` (live tokens/sec and context usage), `notice` (server messages).

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/api/bootstrap` | state, entries, stats, models, commands, sessions, workspace |
| POST | `/api/bootstrap` | force a full re-read |
| GET | `/api/events` | SSE stream |
| POST | `/api/prompt` | `{text, images?, policy?, behavior?}` |
| POST | `/api/abort` | abort the active run |
| POST | `/api/queue/clear` | drop steering/follow-up messages |
| POST | `/api/model` | `{provider, modelId}` |
| POST | `/api/thinking` | `{level}` |
| POST | `/api/policy` | `{policy: full\|plan\|readonly}` |
| POST | `/api/session/new` | start a fresh session |
| POST | `/api/session/switch` | `{path}` — must live under the session dir |
| POST | `/api/session/rename` | `{name}` |
| GET | `/api/sessions?all=1` | session list |
| POST | `/api/compact` | compact context |
| POST | `/api/export` | export the session to HTML (written to the session `exports/` directory) |
| GET | `/api/export/download?file=` | download an exported HTML as an attachment |
| POST | `/api/demo/reset` | rebuild the seeded demo agent (demo mode only) |
| GET | `/api/files?path=` | list a workspace directory |
| GET | `/api/files/search?q=` | path search over a cached workspace index |
| GET | `/api/files/content?path=` | text preview (<= 600 KB) |
| POST | `/api/terminal` | stream a shell command (NDJSON) |
| GET | `/api/log` | server diagnostics |

### Run policy

pi itself has no built-in permission system. The web layer adds a practical policy:

- **完全权限** — no changes, everything runs.
- **计划模式** — prefixes the prompt with an instruction to propose a plan first.
- **只读模式** — prefixes the prompt with a read-only instruction and rejects `/api/terminal` with `403`.

Treat it as a seatbelt, not a sandbox. Use containers or a VM if you need real isolation.

### Request validation

The server is single-user and has no login. To stop a malicious web page from driving it through the browser:

- Requests whose `Host` header is not loopback (`127.0.0.1`, `localhost`, `::1`, or the configured `HOST`) are rejected with `403` (DNS rebinding).
- Browser requests with a cross-site `Origin` (or `Sec-Fetch-Site: cross-site`) are rejected with `403`; `Origin: null` is rejected as well.
- Request bodies must be sent as `application/json`; any other content type gets `415`. Non-browser clients without an `Origin` header (curl, scripts) still work as long as they send `Content-Type: application/json`.
- Workspace paths, terminal working directories and session switches are checked after `realpath` so symlinks cannot escape their root, and static assets are confined to `public/`.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4321` | HTTP port |
| `HOST` | `127.0.0.1` | bind address (loopback only by design) |
| `PI_WEB_CWD` | launch directory | workspace pi operates in |
| `PI_WEB_PI` | auto-detected | path to a pi binary or `cli.js` |
| `PI_WEB_RESUME` | `1` | `0` disables `--continue` on startup |
| `PI_WEB_DEMO` | `0` | `1` forces the scripted demo agent |
| `PI_WEB_SESSION_DIR` | `~/.pi/agent/sessions` | session storage root |
| `PI_WEB_SHELL` | `cmd.exe` / `bash` | shell used by the terminal tool |

pi resolution order: `PI_WEB_PI` → `~/.pi/agent/bin/pi-launcher.js` → `pi` on `PATH`.

## Files

```
.
├── src/
│   ├── server.ts      HTTP, SSE, routes, hub state, terminal streaming
│   ├── pi-bridge.ts   pi --mode rpc subprocess + JSONL framing + command correlation
│   ├── sessions.ts    session directory scanning and summaries
│   └── demo-agent.ts  scripted stand-in with the same record shapes
├── public/
│   ├── index.html
│   ├── styles.css     design tokens, layout, light/dark themes
│   └── js/            app, actions, api, chat, trace, rail, sidebar, overlays, markdown, icons, store, util
├── package.json
└── tsconfig.json
```

Frontend modules are native ES modules — no bundler, no npm dependencies. The server reads TypeScript directly through Node's type stripping, so `node --check` (or `npm run check` with TypeScript installed) is the whole build.

## Limitations

- One pi process per server instance; switching sessions uses `switch_session` rather than a pool.
- The transcript is fully re-rendered on snapshots and patched only for the live message. Very long sessions (>1k entries) will feel heavy; virtualization is the next step.
- In-progress thinking/tool output is client-side; the server treats `get_entries` as the source of truth.
- Extension UI requests (`confirm` / `select` / `input`) cannot be answered in the web UI; they are auto-cancelled and surface a warning notice.
- File search keeps a cached workspace index (up to 60,000 entries, 10 s TTL); files beyond that cap are not searchable.
- If pi exits, the server falls back to demo mode and does not auto-reconnect; restart the server to connect again.
- The server has no authentication and binds loopback. It executes shell commands with your user privileges. Do not expose it to a network.
