# Metis · pi web 工作台

[English](README.md) | **简体中文**

Metis 在浏览器里运行 pi 编程工作台。左侧管理工作区和会话，中间查看对话与运行轨迹，右侧预览文件、执行终端命令和查看用量。

## 快速开始

使用 Node.js 22.19 或更高版本。服务直接运行 TypeScript，无需构建或安装 npm 运行时依赖。

```bash
git clone https://github.com/UltraAIBrain/metis.git
cd metis
npm run demo
```

打开终端中 `open` 一行的完整链接。默认地址为 `http://127.0.0.1:4321`，首次访问会把链接中的令牌写入 HttpOnly Cookie，并从地址栏移除令牌。请勿分享登录链接。按 `Ctrl+C` 停止服务。

**演示模式**使用脚本模拟 pi 回复，无需安装 pi 或配置模型。演示会话只保存在内存中，重启后重置。文件浏览和终端仍会访问本机真实的文件与 shell。

### 连接本机 pi

先在终端运行 `pi`，按需用 `/login` 登录，确认模型可用后退出。停止演示服务，在仓库根目录运行 `npm start`。工作台会启动 `pi --mode rpc`，使用已有的模型、技能和凭据。

首次启动默认使用启动目录，也可通过 `PI_WEB_CWD` 指定目录，或在目标项目中运行 `node /path/to/metis/src/server.ts`。之后按保存的工作区和启动设置打开。找不到 pi 时，可将 `PI_WEB_PI` 设为可执行文件或 CLI 脚本的完整路径。

## 使用工作台

### 工作区与历史

- 点击左侧“工作区”旁的文件夹加号添加已有目录。在工作区的“…”菜单中可重命名、设为默认或移除。重命名只改显示名称，移除会保留磁盘上的目录和会话文件。
- 点击工作区旁的 `+` 新建空白会话，发送首条消息后才进入历史。打开已有会话会切换活动工作区，文件浏览、搜索和新建终端随之切换。
- 在“设置 → 启动时”选择“空白会话”“恢复上次会话”或“选择工作区”。恢复时优先使用上次可用的工作区。没有可用目录时会显示工作区选择页。
- 从左下角“更多”打开“会话管理”“已归档”或“回收站”。归档、置顶和未读标记保存在当前浏览器。

**清空历史会影响所有已添加且当前可用的工作区，包括归档会话。** 先停止正在运行的任务。移入回收站后可在 8 秒内撤销，之后仍可从回收站恢复。真实会话文件会在原目录改用 `.jsonl.pi-trash-…` 后缀，恢复时不会覆盖同名文件。

### 对话与轨迹

- **对话**支持流式回复、Markdown、思考过程和可折叠的工具调用。可复制消息、引用到输入框或跳转到对应轨迹。向上翻阅后点击向下箭头回到最新消息。
- **输入框**支持粘贴或拖入图片。输入 `@` 查找工作区文件，输入 `/` 选择指令或技能。可切换模型、思考等级和运行策略。任务运行中按 Enter 会将消息加入队列。
- **轨迹**顶部显示时长、轮次、助手消息数和工具调用数。时间轴分为输入、模型、工具三行，点击色条可定位事件。配置、系统和上下文事件也会出现在下方列表中。搜索可过滤列表，点击条目查看详情或原始 JSON。

### 右侧工具面板

- **文件浏览**支持目录树和工作区搜索。单击文件夹展开，双击进入目录。搜索时用方向键选择，按 Enter 插入 `@路径`，按 Esc 返回目录列表。切换工作区会重置文件树、搜索和预览标签。
- **文件预览**在独立标签打开最大 600 KiB 的文本文件。Markdown、JSON/JSONC、CSV/TSV、HTML 和 SVG 支持“源码”和“预览”切换。表格最多显示 300 行、40 列。点击“复制路径”复制绝对路径，点击“插入引用”将工作区相对路径以 `@路径` 形式加入输入框。
- **终端** — 仿真实终端的交互面板，每个标签背后是一个持久 shell 会话。提示符（`cwd ❯`）内联在滚动历史中并实时跟随 shell 工作目录，`cd` / `pushd` 在命令之间保持生效。流式输出会解析 ANSI 颜色、回车覆盖（进度条）、退格与制表符。按键：↑/↓ 翻阅历史，Tab 补全 `PATH` 命令与工作区路径，`Ctrl+C` 中断正在运行的命令（杀掉 shell 进程树，下一条命令会在上次已知目录重新拉起 shell）或取消当前行，`Ctrl+L` 清屏，`Ctrl+A/E/U/K/W/D` 按 readline 习惯编辑当前行。命令运行期间仍可继续输入并 Enter 排队下一条；标签上显示运行中小圆点，工具栏状态显示队列数量。工具栏按钮可清屏和重启会话。尚未执行过命令的终端会在切换工作区时自动跟随到新工作区；已有历史的终端保留原 shell（可点击重启迁移）。
- **会话信息** — token / 成本 / 上下文磁贴，消息与工具调用计数，缓存读/写统计，模型 / 思考等级 / 工作区 / 连接等环境信息，以及快捷操作（导出 HTML、压缩上下文、重命名、设置）。

### 外观与快捷键

在“设置”中切换浅色或深色主题。界面字号可选 80% 至 150%，默认 100% 对应旧版的 120%。主题、字号和侧栏宽度保存在浏览器中。

| 快捷键 | 操作 |
| --- | --- |
| <kbd>Ctrl+K</kbd> | 搜索当前会话 |
| <kbd>Ctrl+/</kbd> | 聚焦输入框 |
| <kbd>Ctrl+Shift+F</kbd> | 搜索工作区文件 |
| <kbd>Ctrl+&#96;</kbd> | 打开终端 |
| <kbd>Ctrl+Alt+G</kbd> | 重命名会话 |
| <kbd>Ctrl+Alt+F</kbd> | 分叉会话 |
| <kbd>Ctrl+Alt+U</kbd> | 切换未读标记 |
| <kbd>Ctrl+Alt+A</kbd> | 归档或取消归档 |

登录后可在地址末尾添加 `?rail=files`、`?rail=terminal` 或 `?rail=info` 打开指定工具，使用 `?rail=none` 收起右栏。

扩展的 UI 对话框（`confirm`、`select`、`input`、`editor`）会在浏览器中弹出模态框，回答会回传给 pi；`notify` 显示为 toast，`setTitle` 更新页面标题，`set_editor_text` 替换输入框内容。`setStatus` 与 `setWidget` 会被接收但不会渲染。

## 与 pi 的通信方式

```
浏览器  ── HTTP + SSE ──►  src/server.ts  ── stdio 上的 JSONL ──►  pi --mode rpc
```

`src/pi-bridge.ts` 启动 pi，按严格 JSONL 分帧读取 stdout（仅 LF、UTF-8 解码），按命令 id 关联 `response` 记录，并把其余记录转发给 hub。hub 维护会话的权威视图，把 agent 事件翻译成 SSE 消息，并在每次运行结束后重新读取 `get_entries` / `get_session_stats` / `get_state`。会话新建/切换命令会串行执行并递增会话 epoch，旧会话的事件与快照会被丢弃；浏览器也会忽略 epoch 更旧的快照与事件。

SSE 事件：`snapshot`（完整状态）、`agent`（pi 会话原始事件）、`metrics`（实时 tokens/秒与上下文用量）、`notice`（服务端消息）、`extension_ui`（扩展对话框或单向 UI 更新）、`extension_ui_resolved`（对话框已回答、超时或取消）。

| 方法 | 路由 | 用途 |
| --- | --- | --- |
| GET | `/api/bootstrap` | 状态、条目、统计、模型、指令、会话、工作区 |
| POST | `/api/bootstrap` | 强制完整重读 |
| GET | `/api/events` | SSE 事件流 |
| POST | `/api/prompt` | `{text, images?, policy?, behavior?}` |
| POST | `/api/abort` | 中止当前回合 |
| POST | `/api/queue/clear` | 清空 steering / follow-up 队列消息 |
| POST | `/api/model` | `{provider, modelId}` |
| POST | `/api/thinking` | `{level}` |
| POST | `/api/policy` | `{policy: full\|plan\|readonly}` |
| POST | `/api/session/new` | `{workspace?, name?}` — 在指定工作区新建空会话（缺省为当前活动工作区） |
| POST | `/api/workspaces` | `{path}` — 把本机已有文件夹添加为顶层工作区 |
| POST | `/api/workspaces/remove` | `{path}` — 从列表移除工作区（保留文件夹与会话文件） |
| POST | `/api/workspaces/rename` | `{path, name}` — 仅在侧栏中重命名工作区（不动磁盘上的文件夹） |
| POST | `/api/workspaces/reveal` | `{path}` — 在系统文件管理器中打开工作区或会话目录（或定位到会话文件） |
| POST | `/api/session/fork` | 在当前叶子处分叉活动会话，生成新会话 |
| POST | `/api/preferences` | `{preferred}` / `{startup}` (blank / resume / choose) |
| GET | `/api/history` | 历史列表，添加 `?trash=1` 查看回收站 |
| POST | `/api/session/delete` | `{path}` / `{paths}` 移入回收站 |
| POST | `/api/session/restore` | `{path}` / `{paths}` 恢复会话 |
| POST | `/api/session/switch` | `{path}` — 必须位于会话目录内 |
| POST | `/api/session/rename` | `{name}` |
| GET | `/api/sessions?all=1` | 会话列表 |
| POST | `/api/compact` | 压缩上下文 |
| POST | `/api/export` | 将会话导出为 HTML（写入会话目录的 `exports/`） |
| GET | `/api/export/download?file=` | 以附件方式下载导出的 HTML |
| POST | `/api/demo/reset` | 重建演示代理（仅演示模式） |
| GET | `/api/files?path=` | 列出工作区目录 |
| GET | `/api/files/search?q=` | 基于缓存索引的路径搜索；返回 `{files, truncated}` |
| GET | `/api/files/content?path=` | 文本预览（≤ 600 KiB） |
| GET | `/api/fs/browse?path=` | 添加工作区文件夹选择器的目录列表：`{path, parent, home, roots, entries, truncated}`（默认主目录） |
| POST | `/api/extension/respond` | `{id, value?}` / `{id, confirmed?}` / `{id, cancelled: true}` |
| POST | `/api/terminal/session` | `{cwd?}` 创建持久终端会话 → `{id, cwd, shell}` |
| POST | `/api/terminal` | `{sessionId?, command, cwd?}` 在会话的持久 shell 中执行命令（NDJSON：start / out / exit） |
| POST | `/api/terminal/interrupt` | `{sessionId}` 中断运行中的命令（杀掉 shell 进程树，下一条命令重新拉起） |
| POST | `/api/terminal/close` | `{sessionId}` 关闭会话并杀掉 shell |
| GET | `/api/terminal/complete?sessionId=&line=&cursor=` | Tab 补全候选 `{start, end, items}` |
| GET | `/api/log` | 服务端诊断日志 |
| GET | `/api/health` | 无需令牌的存活探针：`{ok, mode, uptimeMs}` |

### 运行策略

pi 本身没有内置权限系统。Web 层增加了一套实用策略：

- **完全权限** — 不做额外限制，全部放行。
- **计划模式** — 在提示词前加一段指令，要求先给出方案。
- **只读模式** — 在提示词前加只读指令，并以 `403` 拒绝 `/api/terminal`。

它只是安全带，不是沙箱。需要真正隔离时请使用容器或虚拟机。

### 鉴权与绑定地址

服务默认要求访问令牌。设置 `PI_WEB_TOKEN` 可使用固定令牌；设置 `PI_WEB_TOKEN_FILE` 则可把生成的令牌持久化到文件（权限 `0600`，重启后继续复用）；否则每次启动都会生成随机令牌并随登录链接一起打印。浏览器访问带 `?token=` 的链接后会把它换成一个 HttpOnly、SameSite=Strict 的 cookie，并跳转到不含 token 的地址；检测到 `X-Forwarded-Proto: https` 时 cookie 会自动加上 `Secure`（可用 `PI_WEB_COOKIE_SECURE` 覆盖）。非浏览器客户端可发送 `Authorization: Bearer <token>`。`GET /api/health` 是不需要令牌的存活探针，只返回模式与运行时间。设置 `PI_WEB_AUTH=0` 可关闭鉴权，但只有 `HOST` 为回环地址时才允许；未开启鉴权时绑定非回环地址会在启动时被拒绝。

### 请求校验

服务是单用户的。访问令牌与下列校验共同防止恶意网页通过浏览器驱动它：

- `Host` 头不是回环地址（`127.0.0.1`、`localhost`、`::1` 或配置的 `HOST`）的请求会返回 `403`（防 DNS 重绑定）。公网/VPS 部署时请设置 `PI_WEB_ALLOWED_HOSTS` 为你的域名，以便在反向代理后继续执行同样校验。
- 所有响应都会带上 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Frame-Options: DENY` 和严格的 Content-Security-Policy；启动错误提示与主题预加载已拆成独立脚本，页面无需内联 JavaScript。
- 携带跨站 `Origin`（或 `Sec-Fetch-Site: cross-site`）的浏览器请求会返回 `403`；`Origin: null` 同样拒绝。
- 请求体必须使用 `application/json`，其他内容类型返回 `415`。不带 `Origin` 头的非浏览器客户端（curl、脚本）只要发送 `Content-Type: application/json` 仍可正常使用。
- 浏览器没有鉴权 cookie 时会收到 `401` 和令牌输入页；API 客户端收到 `401` JSON。
- 工作区路径、终端的初始工作目录与会话切换都会在 `realpath` 之后校验，防止符号链接逃逸；静态资源限制在 `public/` 内。终端启动后就像普通 shell 一样，可以 `cd` 到工作区之外。

### 部署到 VPS

在 Debian 或 Ubuntu 上准备 Git、curl、systemd、Node.js 22.19 以上版本及可用的 pi。确保服务账户能运行 pi 并读取自己的模型配置。默认服务启用 `ProtectHome=true`，请将依赖放在服务可访问的位置。

```bash
git clone https://github.com/UltraAIBrain/metis.git
cd metis
sudo bash deploy/vps-setup.sh --domain pi.example.com --dry-run
sudo bash deploy/vps-setup.sh --domain pi.example.com
```

替换示例域名。脚本在 `/opt/pi-web` 克隆或更新代码，创建 `piweb` 服务账户，写入 systemd 单元并检查 `/api/health`。重复执行会重写配置，保留已有的非空令牌文件。可用 `--pi-bin` 指定 pi 路径，或用 `--no-nginx` 跳过反向代理配置。

**检查令牌权限。** 脚本以 root 创建的目录和令牌默认可能只有 root 可读。如果服务账户无法读取，服务可能使用临时令牌。以下命令适用于默认账户和路径，重跑部署脚本后也需复查。

```bash
sudo chown root:piweb /etc/pi-web /etc/pi-web/token
sudo chmod 750 /etc/pi-web
sudo chmod 640 /etc/pi-web/token
sudo -u piweb test -r /etc/pi-web/token
sudo systemctl restart pi-web
curl -fsS http://127.0.0.1:4321/api/health
```

脚本仅在已安装 Nginx 时写入 HTTP 配置，默认监听 80 端口。请先配置 HTTPS，再通过公网登录。以下是 TLS 站点内的反向代理片段。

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

`proxy_buffering off` 和较长的读超时能保证 SSE 事件与长时间运行的终端命令不被缓冲截断。监控可直接使用无需令牌的 `GET /api/health`。小规格 VPS 可调低 `PI_WEB_FILE_INDEX_MAX`、`PI_WEB_TERMINAL_MAX_SESSIONS` 等参数；`PI_WEB_SSE_HEARTBEAT_MS` 只在代理要求更长保活间隔时才需要调整。

## 配置

| 变量 | 默认值 | 含义 |
| --- | --- | --- |
| `PORT` | `4321` | HTTP 端口 |
| `HOST` | `127.0.0.1` | 绑定地址；非回环地址必须开启鉴权 |
| `PI_WEB_CWD` | 启动目录 | pi 操作的工作区 |
| `PI_WEB_PI` | 自动探测 | pi 可执行文件或 `cli.js` 的路径 |
| `PI_WEB_RESUME` | 未设置 | 非选择页模式下，1 强制恢复，0 强制空白 |
| `PI_WEB_DEMO` | `0` | 设为 `1` 强制使用脚本化的演示代理 |
| `PI_WEB_SESSION_DIR` | `~/.pi/agent/sessions` | 会话存储根目录 |
| `PI_WEB_WORKSPACES_FILE` | `~/.pi/agent/pi-web-workspaces.json` | 保存已添加工作区文件夹的 JSON 文件 |
| `PI_WEB_SHELL` | `cmd.exe` / `bash` | 终端工具使用的 shell |
| `PI_WEB_TOKEN` | 每次启动生成 | 固定访问令牌 |
| `PI_WEB_TOKEN_FILE` | 未设置 | 持久化生成令牌的文件（创建时权限 `0600`） |
| `PI_WEB_AUTH` | `1` | 设为 `0` 关闭鉴权（仅回环地址） |
| `PI_WEB_ALLOWED_HOSTS` | 未设置 | 逗号分隔的 Host 白名单，公网部署强烈建议设置 |
| `PI_WEB_COOKIE_SECURE` | `auto` | 鉴权 cookie 的 Secure 标志；`1`/`0` 强制覆盖，`auto` 跟随 `X-Forwarded-Proto` |
| `PI_WEB_FILE_INDEX_MAX` | `200000` | 文件索引的最大条目数 |
| `PI_WEB_FILE_INDEX_TTL_MS` | `10000` | 文件搜索索引缓存时间 |
| `PI_WEB_TERMINAL_MAX_SESSIONS` | `16` | 终端会话最大并发数 |
| `PI_WEB_TERMINAL_IDLE_MS` | `1800000` | 空闲终端会话超时 |
| `PI_WEB_SSE_HEARTBEAT_MS` | `20000` | SSE 保活间隔 |

pi 解析顺序：`PI_WEB_PI` → `~/.pi/agent/bin/pi-launcher.js` → `PATH` 上的 `pi`。

## 目录结构

```
.
├── src/
│   ├── server.ts      HTTP、SSE、路由、hub 状态、终端流式输出
│   ├── pi-bridge.ts   pi --mode rpc 子进程 + JSONL 分帧 + 命令关联
│   ├── sessions.ts    会话目录扫描与摘要
│   └── demo-agent.ts  记录结构一致的脚本化演示代理
├── public/
│   ├── index.html
│   ├── styles.css     设计变量、布局、明暗主题
│   └── js/            原生 ES 模块，包括 sidebar、history、chat、trace、rail、panels 等
├── deploy/vps-setup.sh
├── test/
├── package-lock.json
├── package.json
└── tsconfig.json
```

## 开发与验证

在仓库根目录执行以下命令。仅类型检查需要安装开发依赖。

```bash
npm ci
npm run check
node --test test/*.test.js
```

使用 `npm run dev` 启动监听模式，服务端源码变化时自动重启。测试覆盖工作区生命周期、历史恢复和演示消息队列。

## 已知限制

- 每个服务实例只维护一个 pi 进程；切换会话使用 `switch_session`，而不是进程池。真实 pi 模式下，在另一个工作区新建会话会在该目录重启 pi，并恢复之前的模型与思考等级（原内存中的会话会先被关闭）；切到属于其他工作区的会话则留在同一个 pi 进程内，由它切换到该会话的目录。
- 对话视图在收到快照时会整篇重渲染，只对运行中的 live 消息做局部更新；超长会话（>1000 条目）仍可能变慢。轨迹视图只渲染最新 200 条匹配条目，更早的按需加载，泳道刻度尺会把条目合并成最多约 200 段。
- 运行中的思考/工具输出只存在客户端；服务端始终以 `get_entries` 为准。
- 扩展对话框（`confirm` / `select` / `input` / `editor`）可以在浏览器中应答；`setStatus` / `setWidget` 仍被忽略，pi 自身在 RPC 模式下的限制（`custom()` 等）依然存在。
- 文件搜索使用缓存索引（默认最多 200,000 项、10 秒 TTL）；超出上限的文件无法搜到，界面会给出截断提示。工作区更大时可调高 `PI_WEB_FILE_INDEX_MAX` 或调整 `PI_WEB_FILE_INDEX_TTL_MS`。
- 终端基于管道而不是 PTY：`vim`、`htop` 这类全屏交互程序以及需要控制台的程序无法工作，交互式行提示可能会吞掉哨兵行。`Ctrl+C` 会杀掉 shell 进程树（Windows 上通过 `taskkill /T /F`），下一条命令会在上次已知工作目录重新拉起 shell，因此环境变量改动不会在中断后保留。正常命令之间共享持久 shell 状态；关闭标签、重启会话，或超过限制（最多 16 个会话、空闲 30 分钟）都会杀掉 shell。Tab 补全最多返回 500 个候选，单条命令的输出保留最新 4,000 行。
- 正常启动必须连接 pi RPC。pi 进程意外退出时，服务会停止，请重新启动工作台。只有显式指定 `--demo` 或 `PI_WEB_DEMO=1` 才会进入演示模式。
- 服务以你的用户权限执行 shell 命令。访问令牌能保护远程访问，但它不是沙箱；需要真正隔离时请使用容器或虚拟机。
