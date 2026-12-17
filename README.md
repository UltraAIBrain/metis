# pi web workspace

**English** | [简体中文](README.zh-CN.md)

A standalone, dependency-free local web interface for the pi coding agent. It drives `pi --mode rpc` in your workspace and mirrors the session as a three-pane workspace: sessions on the left, transcript and run trajectory in the middle, tools on the right.

It is a single self-contained project — it does not need the pi source tree, a build step, or any npm dependencies. The only thing it expects from pi is a runnable install (`~/.pi/agent/bin/pi-launcher.js` or `pi` on `PATH`).

```
┌─────────────┬───────────────────────────────┬──────────────┐
│ pi [WORKSPACE│  会话标题 · 运行策略 · 后台任务  │ ✦ 开始        │
│ + 新会话     │  对话 │ 轨迹 │ ···              │ 工作区文件     │
│ 文件/技能/插件│  流式消息 · 工具卡片 · 用量       │ 新建终端       │
│ 工作区 + 会话 │  输入框 · 模型 · 权限 · 发送      │ 会话信息/更多工具│
│ 更多 · 连接  │  轮次 · 速率 · token · 缓存 · 上下文│ 多标签工具面板  │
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

Open the link printed in the terminal. It contains the access token (for example `http://127.0.0.1:4321/?token=...`); the first visit stores it in an HttpOnly cookie and redirects to the clean URL. The server keeps working in your terminal; `Ctrl+C` shuts pi down cleanly.

First launch uses the current directory or `PI_WEB_CWD` and opens a blank chat. Later launches use the saved workspaces and startup setting. Sessions, models, skills and credentials are the ones pi already knows about — run `pi` and `/login` first if you have never used pi on this machine.

No pi binary, no credentials, or just want to look around? Run the scripted demo:

```bash
node src/server.ts --demo
# or: npm run demo
```

The demo agent emits the same RPC records as a live bridge, so every view stays interactive.

## What is in the UI

**Workspaces** Use + for a blank chat. It appears in history after the first message. Rename, set a default or remove a workspace from its menu. Removal preserves project and session files and selects another available folder or shows the picker. Startup choices are blank chat, resume last session and workspace picker. Settings live in `~/.pi/agent/pi-web-workspaces.json` or `pi-web-demo-workspaces.json` in demo mode. Override with `PI_WEB_WORKSPACES_FILE`.

**History** Archive or move selected sessions to trash. Clear history covers all available configured workspaces including archives. Stop active tasks first. Undo lasts eight seconds. Trash remains restorable thereafter. Files stay in place with a `.jsonl.pi-trash-…` suffix. Restore never overwrites existing files. Re-add a removed folder to see its history. Archive, pin and unread flags live in this browser. Demo history lives in memory.

**Active workspace** — creating a session in another workspace, or opening one of its sessions, makes that workspace active. In live mode pi restarts in the new folder with the same model and thinking level when a session is created there, and rebinds to the session's directory when an existing session is opened; the sidebar marks the active workspace with a blue dot, and the file browser, workspace search and new terminal sessions follow the active workspace root.

**对话 (transcript)** — streamed assistant output with thinking blocks, Markdown (headings, lists, tables, code with copy buttons), and one collapsible card per tool call that streams arguments and output. Each turn footer carries duration, steps, token usage and timestamp; the meta row expands into model/steps/tokens details. Every message can be copied, quoted back into the composer, cross-linked into the trajectory, or opened as raw JSON. Snapshots keep your reading position when you are scrolled up; a floating ↓ button returns to the latest message.

**轨迹 (trajectory)** — the append-only session entry log: lane ruler for input / model / tool / context, per-entry rows with type chips, search (the input keeps focus while the list filters; a selected row the filter hides is deselected), a detail inspector for the selected row with 概述 / 参数 / 结果 / Schema / 计时 tabs, live run metrics (duration, turns, assistant messages, tool calls), and a live row that grows while the model streams.

**Composer** — multi-line input with image attachments (paste or drag), `@` workspace file completion (a bare `@` lists the active workspace root; typing `/` path segments keeps suggestions alive), `/` slash commands and skills, a grouped model picker with thinking levels, and a run policy switch (完全权限 / 计划模式 / 只读模式). Enter while an IME composition is active never picks a suggestion or sends, so Chinese input behaves normally. The send button stays disabled until there is text or an attachment. While a run is active, Enter queues a follow-up and the send button becomes stop; in demo mode queued prompts still run in order. Switching sessions clears the unsent draft.

**Right rail (tabbed tools)** — opens on the `开始` panel: a centered workspace mark and four launcher cards — 工作区文件 (Ctrl+Shift+F), 新建终端, 会话信息 and 更多工具. Opening a tool creates a tab in the rail — **文件浏览**, **终端**, **会话信息** — with an active underline, per-tab close button and a `+` button to add or switch tabs. When the tabs overflow the strip, circular left/right scroll buttons appear at both ends (disabled at each edge) and newly opened or selected tabs scroll into view automatically. Tabs keep their own state while you move between them:

- **文件浏览** — a folder tree combined with workspace search. Absolute path bar (click to copy), refresh (keeps expanded folders), up-one-level. Folders show a chevron and expand/collapse inline on click, loading children lazily with a connector line for nested levels; double-click opens a folder as the root. Files use colored type icons (JS/TS, JSON, HTML, Markdown, CSS, scripts, configs, images…). The `@` button on row hover or keyboard focus inserts an `@path` reference. File previews: clicking a file opens it in its own rail tab (tab title = file name, with the same colored type icon as the tree, one tab per file, re-clicking focuses the existing tab) with a type-icon path bar, size/line count, refresh, icon-labeled copy path / insert to composer actions, and scrollable content. Common document formats render automatically: Markdown (headings, tables, code, links), JSON/JSONC (pretty-printed with syntax colors), CSV/TSV tables (capped at 300 rows × 40 columns), HTML in a script-disabled sandboxed frame, and SVG images; rendered formats have a 渲染/源码 toggle, while plain text and code open in a code panel with copy. Loading and error states show a status icon, and binary or oversized files report a clear error in the tab. The search box searches the whole workspace from a cached index and handles keyboard navigation: ↑/↓ pick a result, Enter inserts `@path` into the composer, Esc (or the clear button) returns to the directory listing. `Ctrl+Shift+F` opens this tab and focuses the search box. Directory state, search results and file preview tabs belong to the active workspace and are reset automatically when you switch workspaces.
- **终端** — a real-terminal-style pane backed by a persistent shell session per tab. The prompt (`cwd ❯`) sits inline in the scrollback and follows the shell's live working directory; `cd`/`pushd` persist between commands. Streamed output interprets ANSI colors, carriage-return overwrites (progress bars), backspaces and tabs. Keys: ↑/↓ walk history, Tab completes commands from `PATH` and workspace paths, `Ctrl+C` interrupts the running command (kills the shell process tree, then restarts a shell in the last known directory) or cancels the current line, `Ctrl+L` clears the screen, and `Ctrl+A/E/U/K/W/D` edit the line readline-style. Typing continues while a command runs and Enter queues the next command; the tab shows a running dot and the status shows the queue count. Toolbar buttons clear the screen and restart the session. A terminal that has not run a command yet follows a workspace switch automatically; one with history keeps its shell (use restart to move it).
- **会话信息** — token/cost/context tiles, message & tool counters, cache reads/writes, environment info, and quick actions (export HTML, compact context, rename, settings).

**Extras** — light/dark themes (the saved theme, font size and sidebar width are applied before first paint), interface font size (80–150%, persisted locally), keyboard focus rings and reduced-motion support, `Ctrl+Shift+F` files search, `Ctrl+\`` terminal tab, `Ctrl+/` focus composer, `Ctrl+Alt+G` rename session, `Ctrl+Alt+F` fork session, `Ctrl+Alt+U` toggle unread, `Ctrl+Alt+A` toggle archive, session export to HTML (demo mode writes a real, downloadable HTML file too), context compaction, queue clearing, and prompt-template/skill discovery from `get_commands`. Deep links: `?rail=files|terminal|info` opens that tab, `?rail=none` starts collapsed.

Extension UI dialogs (`confirm`, `select`, `input`, `editor`) open as modals and their answers are sent back to pi. `notify` becomes a toast, `setTitle` updates the document title, and `set_editor_text` replaces the composer contents. `setStatus` and `setWidget` are accepted but not rendered.

## How it talks to pi

```
browser  ── HTTP + SSE ──►  src/server.ts  ── JSONL over stdio ──►  pi --mode rpc
```

`src/pi-bridge.ts` spawns pi, frames strict JSONL on stdout (LF only, UTF-8 decoder), correlates `response` records by command id, and forwards every other record to the hub. The hub keeps an authoritative view of the session, translates agent events into SSE messages, and re-reads `get_entries` / `get_session_stats` / `get_state` after each run settles. Session switch/new commands are serialized, increment a session epoch, and events or snapshots from the replaced session are dropped; the browser also ignores snapshots and events with an older epoch.

SSE events: `snapshot` (full state), `agent` (raw Pi session event), `metrics` (live tokens/sec and context usage), `notice` (server messages), `extension_ui` (extension dialog or fire-and-forget update), and `extension_ui_resolved` (dialog answered, timed out, or cancelled).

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
| POST | `/api/session/new` | `{workspace?, name?}` — start a fresh session in that workspace (defaults to the active one) |
| POST | `/api/workspaces` | `{path}` — add an existing folder as a top-level workspace |
| POST | `/api/workspaces/remove` | `{path}` — remove a workspace from the list (keeps folder and sessions) |
| POST | `/api/workspaces/rename` | `{path, name}` — rename a workspace in the sidebar only (the folder is untouched) |
| POST | `/api/workspaces/reveal` | `{path}` — open a workspace or session folder (or select a session file) in the OS file manager |
| POST | `/api/session/fork` | branch the active session at its current leaf into a new session |
| POST | `/api/preferences` | `{preferred}` / `{startup}` (blank / resume / choose) |
| GET | `/api/history` | History or `?trash=1` for trash |
| POST | `/api/session/delete` | `{path}` / `{paths}` move to trash |
| POST | `/api/session/restore` | `{paths}` restore sessions |
| POST | `/api/session/switch` | `{path}` — must live under the session dir |
| POST | `/api/session/rename` | `{name}` |
| GET | `/api/sessions?all=1` | session list |
| POST | `/api/compact` | compact context |
| POST | `/api/export` | export the session to HTML (written to the session `exports/` directory) |
| GET | `/api/export/download?file=` | download an exported HTML as an attachment |
| POST | `/api/demo/reset` | rebuild the seeded demo agent (demo mode only) |
| GET | `/api/files?path=` | list a workspace directory |
| GET | `/api/files/search?q=` | path search over a cached workspace index; returns `{files, truncated}` |
| GET | `/api/files/content?path=` | text preview (<= 600 KB) |
| GET | `/api/fs/browse?path=` | folder-only listing for the add-workspace picker: `{path, parent, home, roots, entries, truncated}` (defaults to the home directory) |
| POST | `/api/extension/respond` | `{id, value?}` / `{id, confirmed?}` / `{id, cancelled: true}` |
| POST | `/api/terminal/session` | `{cwd?}` create a persistent terminal session → `{id, cwd, shell}` |
| POST | `/api/terminal` | `{sessionId?, command, cwd?}` run a command in the session's persistent shell (NDJSON: start / out / exit) |
| POST | `/api/terminal/interrupt` | `{sessionId}` interrupt the running command (kills the shell tree; next command respawns it) |
| POST | `/api/terminal/close` | `{sessionId}` close the session and kill its shell |
| GET | `/api/terminal/complete?sessionId=&line=&cursor=` | Tab completion candidates `{start, end, items}` |
| GET | `/api/log` | server diagnostics |
| GET | `/api/health` | unauthenticated liveness probe: `{ok, mode, uptimeMs}` |

### Run policy

pi itself has no built-in permission system. The web layer adds a practical policy:

- **完全权限** — no changes, everything runs.
- **计划模式** — prefixes the prompt with an instruction to propose a plan first.
- **只读模式** — prefixes the prompt with a read-only instruction and rejects `/api/terminal` with `403`.

Treat it as a seatbelt, not a sandbox. Use containers or a VM if you need real isolation.

### Authentication and binding

The server requires an access token by default. Set `PI_WEB_TOKEN` for a stable token, or `PI_WEB_TOKEN_FILE` to keep a generated token on disk (created with mode `0600`, reused on restart); otherwise a random token is generated per start and printed with the login link. The browser exchanges `?token=` for an HttpOnly, SameSite=Strict cookie and redirects to the URL without the token; the cookie gains `Secure` automatically when TLS termination is detected via `X-Forwarded-Proto: https` (override with `PI_WEB_COOKIE_SECURE`). Non-browser clients can send `Authorization: Bearer <token>`. `GET /api/health` is an unauthenticated liveness probe that only reports mode and uptime. Set `PI_WEB_AUTH=0` to disable authentication, which is only allowed while `HOST` is a loopback address; binding a non-loopback address without authentication is refused at startup.

### Request validation

The server is single-user. Token authentication plus the following checks stop a malicious web page from driving it through the browser:

- Requests whose `Host` header is not loopback (`127.0.0.1`, `localhost`, `::1`, or the configured `HOST`) are rejected with `403` (DNS rebinding). On a public/VPS bind, set `PI_WEB_ALLOWED_HOSTS` to your hostname(s) to enforce the same check there.
- Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and a strict Content-Security-Policy; the boot-error and theme-init helpers are separate scripts so no inline JavaScript is needed.
- Browser requests with a cross-site `Origin` (or `Sec-Fetch-Site: cross-site`) are rejected with `403`; `Origin: null` is rejected as well.
- Request bodies must be sent as `application/json`; any other content type gets `415`. Non-browser clients without an `Origin` header (curl, scripts) still work as long as they send `Content-Type: application/json`.
- Browser clients without an auth cookie get `401` plus a token entry page; API clients get `401` JSON.
- Workspace paths, initial terminal working directories and session switches are checked after `realpath` so symlinks cannot escape their root, and static assets are confined to `public/`. Once started, terminal commands behave like a normal shell and may `cd` outside the workspace.

### Running on a cloud VPS

**One command** (Debian/Ubuntu with Node.js >= 22.19):

```bash
git clone https://github.com/UltraAIBrain/metis.git /opt/pi-web && cd /opt/pi-web && sudo bash deploy/vps-setup.sh --domain pi.example.com
```

The script clones/updates the repo, creates a `piweb` system user and workspace, writes a persistent token (`/etc/pi-web/token`, mode `0600`), installs a hardened systemd unit and an Nginx proxy stub, enables the service and checks `/api/health`. It is idempotent: re-running only pulls updates and leaves the token intact. Use `--dry-run` to preview, `--no-nginx` to skip Nginx, `--port`, `--workspace`, `--user`, `--token-file` or `--pi-bin` to override defaults; `npm run deploy:vps -- --domain ...` is equivalent once the repo is checked out.

Bind to localhost and let a TLS reverse proxy handle public traffic. A minimal systemd unit (the same shape the script generates):

```ini
[Unit]
Description=pi web workspace
After=network.target

[Service]
Type=simple
User=pi
WorkingDirectory=/home/pi/metis
Environment=HOST=127.0.0.1
Environment=PORT=4321
Environment=PI_WEB_CWD=/home/pi/work
Environment=PI_WEB_ALLOWED_HOSTS=pi.example.com
Environment=PI_WEB_TOKEN_FILE=/etc/pi-web/token
ExecStart=/usr/bin/node src/server.ts
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
```

Create `/etc/pi-web/token` once with restrictive permissions (`install -d -m 700 /etc/pi-web && umask 077 && printf '%s\n' 'your-long-random-token' > /etc/pi-web/token`), then use `https://pi.example.com/?token=...` to sign in. The token is stripped from the URL and stored in a `Secure` HttpOnly cookie because the proxy forwards `X-Forwarded-Proto: https`.

Nginx example:

```nginx
location / {
    proxy_pass http://127.0.0.1:4321;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 300s;
    client_max_body_size 40m;
}
```

`proxy_buffering off` and the long read timeout keep SSE events and long terminal commands flowing. `GET /api/health` can be used by monitoring without a token. For smaller VPS instances, lower `PI_WEB_FILE_INDEX_MAX`, `PI_WEB_TERMINAL_MAX_SESSIONS` and `PI_WEB_SESSION_DIR` retention as needed; raise `PI_WEB_SSE_HEARTBEAT_MS` only if your proxy requires a longer keepalive interval.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4321` | HTTP port |
| `HOST` | `127.0.0.1` | bind address; non-loopback requires authentication |
| `PI_WEB_CWD` | launch directory | workspace pi operates in |
| `PI_WEB_PI` | auto-detected | path to a pi binary or `cli.js` |
| `PI_WEB_RESUME` | unset | Outside picker mode, 1 forces resume and 0 forces blank |
| `PI_WEB_DEMO` | `0` | `1` forces the scripted demo agent |
| `PI_WEB_SESSION_DIR` | `~/.pi/agent/sessions` | session storage root |
| `PI_WEB_WORKSPACES_FILE` | `~/.pi/agent/pi-web-workspaces.json` | JSON file storing the added workspace folders |
| `PI_WEB_SHELL` | `cmd.exe` / `bash` | shell used by the terminal tool |
| `PI_WEB_TOKEN` | generated per start | fixed access token |
| `PI_WEB_TOKEN_FILE` | unset | file used to persist a generated token (created `0600`) |
| `PI_WEB_AUTH` | `1` | `0` disables auth (loopback only) |
| `PI_WEB_ALLOWED_HOSTS` | unset | comma-separated Host allowlist; strongly recommended on a public bind |
| `PI_WEB_COOKIE_SECURE` | `auto` | `1`/`0` override for the auth cookie Secure flag; `auto` follows `X-Forwarded-Proto` |
| `PI_WEB_FILE_INDEX_MAX` | `200000` | maximum indexed workspace entries |
| `PI_WEB_FILE_INDEX_TTL_MS` | `10000` | file-search index cache lifetime |
| `PI_WEB_TERMINAL_MAX_SESSIONS` | `16` | maximum concurrent terminal sessions |
| `PI_WEB_TERMINAL_IDLE_MS` | `1800000` | idle terminal session timeout |
| `PI_WEB_SSE_HEARTBEAT_MS` | `20000` | SSE keepalive interval |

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
│   └── js/            app, actions, api, chat, trace, rail, terminal, sidebar, overlays, extensions, markdown, doc-preview, icons, store, util, context, boot-error, theme-init
├── package.json
└── tsconfig.json
```

The frontend uses native ES modules. Node runs the server directly with type stripping. Running the app requires no build or npm install. For type checking, run `npm ci` once to install the development dependencies, then `npm run check`.

## Limitations

- One pi process per server instance; switching sessions uses `switch_session` rather than a pool. In live mode, starting a session in another workspace restarts pi in that folder, restoring the previous model and thinking level (the previous in-memory session is closed first); switching to a session owned by another workspace stays in the same pi process, which rebinds to that session's directory.
- The transcript is fully re-rendered on snapshots and patched only for the live message; very long sessions (>1k entries) can still feel heavy. The trajectory view renders the newest 200 matching rows and loads earlier rows on demand, and its lane ruler merges rows into at most about 200 segments.
- In-progress thinking/tool output is client-side; the server treats `get_entries` as the source of truth.
- Extension dialogs (`confirm` / `select` / `input` / `editor`) are answered in the browser; `setStatus` / `setWidget` are ignored, and RPC-mode limitations of pi itself still apply (`custom()` etc.).
- File search keeps a cached workspace index (200,000 entries by default, 10 s TTL); entries beyond the cap are not searchable and the UI shows a truncation warning. Raise `PI_WEB_FILE_INDEX_MAX` or tune `PI_WEB_FILE_INDEX_TTL_MS` for larger workspaces.
- The terminal is pipe-based, not a PTY: full-screen TUIs (`vim`, `htop`) and programs that require a console will not work, and interactive line prompts may consume the sentinel line. `Ctrl+C` kills the shell process tree (on Windows via `taskkill /T /F`) and the next command starts a fresh shell in the last known working directory, so environment changes do not survive an interrupt. Normal commands share persistent shell state; closing the tab, restarting the session, or exceeding the limits (16 sessions, 30 minutes idle) kills the shell. Tab completion lists at most 500 candidates and a command's output keeps the newest 4,000 lines.
- Normal startup requires a working pi RPC connection. If pi exits unexpectedly, restart the server. Demo mode requires an explicit `--demo` or `PI_WEB_DEMO=1`.
- The server executes shell commands with your user privileges. Token auth protects remote access, but it is not a sandbox; use a container or VM for real isolation.
