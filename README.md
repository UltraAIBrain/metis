# Metis · pi web workspace

**English** | [简体中文](README.zh-CN.md)

Metis brings the pi coding agent to your browser. Manage workspaces and sessions on the left, follow conversations and run traces in the center, and preview files, run commands or inspect usage on the right.

## Quick start

Use Node.js 22.19 or later. The base workspace runs without a build or npm install. Run `npm ci` for the optional interactive terminal.

```bash
git clone https://github.com/UltraAIBrain/metis.git
cd metis
npm run demo
```

Open the full URL on the terminal’s `open` line. The default address is `http://127.0.0.1:4321`. On first access the server exchanges the URL token for an HttpOnly cookie and redirects to a clean URL. Keep the login link private. Press `Ctrl+C` to stop the server.

**Demo mode** uses scripted replies and needs no pi installation or model credentials. Demo sessions live in memory and reset on restart. The file browser and terminal still access your actual files and shell.

### Connect to a local pi installation

Run `pi` in a terminal, use `/login` if needed, and verify that your model works. Exit pi, stop the demo server and run `npm start` from the repository root. Metis starts `pi --mode rpc` with your existing models, skills and credentials.

On first launch the workspace defaults to the launch directory. Set `PI_WEB_CWD` to choose a different folder or run `node /path/to/metis/src/server.ts` from your project. Later launches use saved workspaces and startup preferences. If discovery fails, set `PI_WEB_PI` to the full path of the executable or CLI script.

## Using the workspace

### Workspaces and history

- Use the folder-plus button beside 工作区 to add an existing directory. The workspace menu lets you rename it, make it the default or remove it. Renaming changes the display name only. Removing a workspace leaves its directory and session files intact.
- Click `+` beside a workspace for a blank chat. It enters history after the first message. Opening a saved session activates its workspace for file browsing, search and new terminals.
- Under 设置 → 启动时, choose a blank chat, resume the last session or pick a workspace at startup. Resume prefers the last workspace if available. With no available directories, the picker opens.
- Open 更多 at the bottom left for session management (会话管理), archives (已归档) and trash (回收站). Archive, pin and unread flags are local to the browser.

**Clear history affects all configured, available workspaces, including archived sessions.** Stop running tasks first. Undo a move to trash within eight seconds or restore from trash later. Live session files stay in place with a `.jsonl.pi-trash-…` suffix. Restore refuses to overwrite an existing file.

### Runtime profiles and small VPS deployments

The default `PI_WEB_MODE=auto` selects a profile at startup using the visible memory limit and available CPU capacity. Transient load changes do not switch profiles. Open 会话信息 → 服务器资源 to see the active profile, host CPU load, available memory, free workspace disk space and concurrency usage. The visible panel refreshes about every five seconds.

| Profile | Extra workers | Terminals | Terminal / worker idle minutes | Cached entries / TTL seconds | Concurrent searches |
| --- | ---: | ---: | ---: | ---: | ---: |
| `lite` | 0 | 2 | 5 / 10 | 10,000 / 30 | 1 |
| `standard` | 1–2 | 6 | 15 / 30 | 75,000 / 15 | 2 |
| `performance` | 3 | 16 | 30 / 60 | 200,000 / 10 | 3 |

Auto selects lite below 1.5 GiB or 0.75 CPU cores, performance at 6 GiB or more with at least 3 cores, and standard otherwise. Standard allows one extra worker below 3 GiB or 1.5 cores. Service quotas can reduce detected capacity below the advertised VPS size.

On Linux, use `PI_WEB_MODE=lite npm start` to force lite. Individual environment overrides take precedence over profile defaults. Below 15% memory headroom (threshold clamped to 128–384 MiB), new workers and terminal processes are paused and the search cache is released. Every 30 seconds the server checks idle resources. Automatic worker cleanup only closes disconnected sessions without running tasks, pending confirmations or active terminals. Reclaiming a demo worker discards its in-memory data.

### Parallel sessions and recovery

In the main window, open 更多 → 并行会话, create a session in the current workspace and click 打开. Each worker gets a separate pi process, session and event stream. You can switch workspaces in the main window while workers run. Closing a browser tab leaves the worker running. Refresh the list to inspect status, stop tasks and close workers. Close workers before removing workspaces or moving sessions to or from trash.

Run policies persist per workspace. Windows in the same workspace share policies and files. Avoid concurrent edits to the same file. Switching to read-only closes its terminals but cannot retract commands already sent to the model.

After a refresh or network interruption, the browser restores streaming text, thinking, tool output and queued messages from server memory. If pi exits unexpectedly, the server tries to reconnect up to three times per minute using the known session file when available. Retry manually if needed. Check the task before continuing. Interrupted commands are never automatically resubmitted.

### Conversation and trace

- **Conversation (对话)** streams replies, Markdown, thinking and collapsible tool calls. Copy a message, quote it in the composer or jump to its trace entry. Use the down arrow to return to the latest message.
- **Composer** accepts pasted or dropped images. Type `@` for workspace files or `/` for commands and skills. Choose a model, thinking level and run policy. Enter queues a message while a task runs.
- **Trace (轨迹)** shows duration, turns, assistant messages and tool calls. Click a segment in the input, model or tool lane to find its event. The list also includes configuration, system and context events. Search filters the list. Select a row for details or raw JSON.

### Right-hand tools

- **Files (文件浏览)** combines a folder tree and workspace search. Click to expand a folder or double-click to enter it. In search, use the arrow keys to select a result, Enter to insert `@path` and Esc to return to the tree. Switching workspaces resets the tree, search and preview tabs.
- **File previews** open text files up to 600 KiB in separate tabs. Toggle source (源码) and preview (预览) for Markdown, JSON/JSONC, CSV/TSV, HTML and SVG. Tables show up to 300 rows and 40 columns. 复制路径 copies the absolute path. 插入引用 adds a workspace-relative `@path` to the composer.
- **Built-in terminal (终端)** uses a persistent shell. Use the arrow keys for history, Tab for completion and `Ctrl+L` to clear. Interrupting a running command with `Ctrl+C` ends the shell process tree. The next command starts a new shell.
- **Interactive terminal (交互终端)** requires `npm ci` in the repository root. Open it from the terminal toolbar, verify the path and click 启动终端. It uses `node-pty` and xterm.js for interactive prompts and full-screen applications. Closing the page, changing workspaces or reaching the idle timeout ends the session. The built-in terminal remains available if the native module is unavailable.
- **会话信息** — token/cost/context tiles, message & tool counters, cache reads/writes, environment info, and quick actions (export HTML, compact context, rename, settings).

### Appearance and shortcuts

Choose a light or dark theme in Settings (设置). Font sizes range from 80% to 150%. The new default of 100% matches the previous 120%. The browser remembers theme, font size and sidebar width.

| Shortcut | Action |
| --- | --- |
| <kbd>Ctrl+K</kbd> | Search the current conversation |
| <kbd>Ctrl+/</kbd> | Focus the composer |
| <kbd>Ctrl+Shift+F</kbd> | Search workspace files |
| <kbd>Ctrl+&#96;</kbd> | Open terminal |
| <kbd>Ctrl+Alt+G</kbd> | Rename session |
| <kbd>Ctrl+Alt+F</kbd> | Fork session |
| <kbd>Ctrl+Alt+U</kbd> | Toggle unread |
| <kbd>Ctrl+Alt+A</kbd> | Toggle archive |

After login, append `?rail=files`, `?rail=terminal` or `?rail=info` to open a tool, or `?rail=none` to collapse the panel.

Extension UI dialogs (`confirm`, `select`, `input`, `editor`) open as modals and their answers are sent back to pi. `notify` becomes a toast, `setTitle` updates the document title, and `set_editor_text` replaces the composer contents. `setStatus` and `setWidget` appear as plain text around the composer.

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
| GET | `/api/resources` | Current profile, capacity and usage |
| GET, POST | `/api/workers` | List workers or send `{action: "start", cwd}`, `{action: "abort", id}` or `{action: "close", id}` |
| POST | `/api/reconnect` | Retry a failed pi connection |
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
| POST | `/api/session/restore` | `{path}` / `{paths}` restore sessions |
| POST | `/api/session/switch` | `{path}` — must live under the session dir |
| POST | `/api/session/rename` | `{name}` |
| GET | `/api/sessions?all=1` | session list |
| POST | `/api/compact` | compact context |
| POST | `/api/export` | export the session to HTML (written to the session `exports/` directory) |
| GET | `/api/export/download?file=` | download an exported HTML as an attachment |
| POST | `/api/demo/reset` | rebuild the seeded demo agent (demo mode only) |
| GET | `/api/files?path=` | list a workspace directory |
| GET | `/api/files/search?q=&cursor=` | 40 results per page. Pass `next` as the cursor. `truncated` indicates unreadable directories |
| GET | `/api/files/content?path=` | text preview (<= 600 KiB) |
| GET | `/api/fs/browse?path=` | folder-only listing for the add-workspace picker: `{path, parent, home, roots, entries, truncated}` (defaults to the home directory) |
| POST | `/api/extension/respond` | `{id, value?}` / `{id, confirmed?}` / `{id, cancelled: true}` |
| POST | `/api/terminal/pty` | `{cwd, cols, rows}` opens an NDJSON stream, `{id, data}` writes input, `{id, cols, rows}` resizes |
| POST | `/api/terminal/session` | `{cwd?}` create a persistent terminal session → `{id, cwd, shell}` |
| POST | `/api/terminal` | `{sessionId?, command, cwd?}` run a command in the session's persistent shell (NDJSON: start / out / exit) |
| POST | `/api/terminal/interrupt` | `{sessionId}` interrupt the running command (kills the shell tree; next command respawns it) |
| POST | `/api/terminal/close` | `{sessionId}` close the session and kill its shell |
| GET | `/api/terminal/complete?sessionId=&line=&cursor=` | Tab completion candidates `{start, end, items}` |
| GET | `/api/log` | server diagnostics |
| GET | `/api/health` | unauthenticated liveness probe: `{ok, mode, uptimeMs}` |

### Run policy

The workspace supports these run policies.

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

### VPS deployment

On Debian or Ubuntu, prepare Git, curl, systemd, Node.js 22.19 or later and pi. The service account needs access to pi and its own model configuration. The default unit uses `ProtectHome=true`, so keep dependencies accessible to the service.

```bash
git clone https://github.com/UltraAIBrain/metis.git
cd metis
sudo bash deploy/vps-setup.sh --domain pi.example.com --dry-run
sudo bash deploy/vps-setup.sh --domain pi.example.com
```

Use `--mode lite` to override `--mode auto`. The dry run prints systemd limits for the service, including pi and terminal subprocesses. Installation sets `MemoryHigh` at 65% of detected RAM, `MemoryMax` at 80%, and `CPUQuota` at 85% of CPU capacity. Processes can be terminated at the hard limit. Regenerate limits after resizing the VPS. For an already running service, finish active tasks before applying updates with `sudo systemctl restart pi-web`. Direct `npm start` does not impose system limits.

Replace the example domain. The script clones or updates the code in `/opt/pi-web`, creates the `piweb` account, writes the systemd unit and checks `/api/health`. Reruns rewrite configuration and keep an existing nonempty token file. Use `--pi-bin` to specify pi or `--no-nginx` to skip proxy configuration.

**Check token permissions.** The root-run installer can leave the directory and token accessible only to root. If the service cannot read the file, it may use a temporary token. For the default account and paths, run the following commands and recheck after rerunning setup.

```bash
sudo chown root:piweb /etc/pi-web /etc/pi-web/token
sudo chmod 750 /etc/pi-web
sudo chmod 640 /etc/pi-web/token
sudo -u piweb test -r /etc/pi-web/token
sudo systemctl restart pi-web
curl -fsS http://127.0.0.1:4321/api/health
```

The installer writes an HTTP configuration on port 80 only if Nginx is installed. Configure HTTPS before signing in over a public network. Use this proxy block within the TLS site.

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
| `PI_WEB_MODE` | `auto` | `auto`, `lite`, `standard`, `performance` |
| `PI_WEB_WORKER_IDLE_MS` | profile | Idle timeout for disconnected workers in milliseconds |
| `PI_WEB_MAX_WORKERS` | profile | Extra worker limit, 0 disables workers, maximum 8 |
| `PI_WEB_FILE_INDEX_MAX` | profile | Maximum cached entries, independent of search coverage |
| `PI_WEB_FILE_INDEX_TTL_MS` | profile | file-search index cache lifetime |
| `PI_WEB_TERMINAL_MAX_SESSIONS` | profile | maximum concurrent terminal sessions |
| `PI_WEB_TERMINAL_IDLE_MS` | profile | idle terminal session timeout |
| `PI_WEB_SSE_HEARTBEAT_MS` | `20000` | SSE keepalive interval |

pi resolution order: `PI_WEB_PI` → `~/.pi/agent/bin/pi-launcher.js` → `pi` on `PATH`.

## Files

```
.
├── src/
│   ├── server.ts      HTTP, SSE, routes, hub state, terminal streaming
│   ├── pi-bridge.ts   pi --mode rpc subprocess + JSONL framing + command correlation
│   ├── sessions.ts    session directory scanning and summaries
│   ├── resources.ts
│   ├── run-state.ts
│   ├── file-search.ts
│   ├── pty.ts
│   └── demo-agent.ts  scripted stand-in with the same record shapes
├── public/
│   ├── index.html
│   ├── styles.css     design tokens, layout, light/dark themes
│   └── js/            native ES modules including sidebar, history, chat, trace, rail and panels
├── deploy/vps-setup.sh
├── test/
├── package-lock.json
├── package.json
└── tsconfig.json
```

## Development and verification

Run these commands from the repository root. Only type checking needs the development dependencies.

```bash
npm ci
npm run check
node --test test/*.test.js
```

`npm run dev` restarts the server on source changes. Tests use a fixture RPC process to verify reconnects, parallel sessions and live state. The interactive terminal test skips if `node-pty` is unavailable.

## Limitations

- Live startup still requires pi RPC. In-memory runs, workers and demo sessions do not survive a server restart. Live snapshots retain the last 20,000, 50,000 or 100,000 characters per tool in lite, standard or performance mode.
- The transcript window holds up to 100 message groups. The trace starts with 200 matches and loads earlier rows on demand. Full snapshots still transfer the history, so very long sessions cost more to transfer and parse.
- Directory caching watches up to 512 directories and uses expiry elsewhere. Uncached directories are scanned again. Ignore rules still exclude most hidden paths and build outputs.
- Extensions remain limited to the pi RPC protocol. Arbitrary custom terminal interfaces are unsupported. Use the interactive terminal for full-screen programs.
- This is a single-user service. Processes share OS permissions. Access tokens and run policies do not provide system isolation. Run commands only in trusted projects.
