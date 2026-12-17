# pi web 工作台

[English](README.md) | **简体中文**

面向 pi coding agent 的独立、零依赖本地 Web 界面。它在你的工作区中驱动 `pi --mode rpc`，把会话镜像成三栏工作台：左侧会话列表，中间对话与运行轨迹，右侧工具面板。

这是一个完全自包含的项目——不需要 pi 源码树、不需要构建步骤、也没有任何 npm 依赖。它对 pi 的唯一要求是有一个可运行的安装（`~/.pi/agent/bin/pi-launcher.js` 或 `PATH` 上的 `pi`）。

```
┌─────────────┬───────────────────────────────┬──────────────┐
│ pi [WORKSPACE│  会话标题 · 运行策略 · 后台任务  │ ✦ 开始        │
│ + 新会话     │  对话 │ 轨迹 │ ···              │ 工作区文件     │
│ 文件/技能/插件│  流式消息 · 工具卡片 · 用量       │ 新建终端       │
│ 工作区 + 会话 │  输入框 · 模型 · 权限 · 发送      │ 会话信息/更多工具│
│ 更多 · 连接  │  轮次 · 速率 · token · 缓存 · 上下文│ 多标签工具面板  │
└─────────────┴───────────────────────────────┴──────────────┘
```

## 快速开始

前置条件：Node.js >= 22.19（直接通过类型擦除运行 TypeScript），以及已安装并登录的 pi。在希望 pi 工作的项目目录中启动服务：

```bash
# 在你想让 pi 工作的目录中执行
node /path/to/pi-web/src/server.ts

# 或在本仓库根目录执行（工作区默认为启动目录）
npm start
```

打开终端里打印的链接。链接带有访问令牌（例如 `http://127.0.0.1:4321/?token=...`）；第一次访问会把它写入 HttpOnly cookie，然后跳转到去掉 token 的地址。服务会持续运行在当前终端中，按 `Ctrl+C` 会干净地关闭 pi。

首次启动使用当前目录（或 `PI_WEB_CWD`），默认打开空白会话。之后使用保存的工作区列表和启动设置。会话、模型、技能与凭据都沿用 pi 已知的配置——如果这台机器还没用过 pi，请先运行 `pi` 并执行 `/login`。

没有 pi 可执行文件、没有凭据，或者只是想随便看看？运行脚本化的演示模式：

```bash
node src/server.ts --demo
# 或者：npm run demo
```

演示代理会发出与真实桥完全相同的 RPC 记录，所以所有视图都可以正常交互。

## 界面功能

**会话（左栏）** 用工作区旁的 + 新建会话，发送消息后才进入历史。工作区菜单支持设为默认、重命名和移除。移除会保留目录和会话文件，移除活动工作区会切换到其他可用目录，全部移除后显示添加页。可在设置中选择空白会话、恢复上次会话或启动时选择工作区。配置保存在 `~/.pi/agent/pi-web-workspaces.json`，演示模式使用独立的 `pi-web-demo-workspaces.json`。可用 `PI_WEB_WORKSPACES_FILE` 指定配置路径。

**会话管理** 支持批量归档、移入回收站和清空已添加且可用的工作区历史（包括归档）。进行中的任务需先停止。8 秒内可撤销，之后仍可从回收站恢复。文件保留在原会话目录，后缀改为 `.jsonl.pi-trash-…`，不会自动清理。恢复时不会覆盖同名文件。移除工作区后重新添加原目录即可再次查看。归档、置顶和未读标记保存在当前浏览器。演示会话仅存于内存。

**活动工作区** — 在某个工作区新建会话，或打开它名下的会话，都会把该工作区设为活动工作区。真实 pi 模式下，新建会话会在新目录重启 pi 并恢复之前的模型与思考等级，打开已有会话则由 pi 在进程内切换到该会话的目录；侧栏用蓝色圆点标记活动工作区，文件浏览、工作区搜索和新建终端也会跟随活动工作区根目录。

**对话** — 流式助手输出、思考块、Markdown（标题、列表、表格、可复制的代码块），以及每次工具调用一张可折叠卡片，实时流式展示参数与输出。每轮底部显示时长、步骤、token 用量与时间戳；元信息行可展开查看模型 / 步骤 / token 明细。每条消息都可以复制、引用回输入框、跳转到轨迹，或查看原始 JSON。向上翻阅历史时快照刷新不会打断阅读位置，右下角的 ↓ 悬浮按钮可回到最新消息。

**轨迹** — 只追加的会话条目日志：输入 / 模型 / 工具 / 上下文四泳道刻度尺、带类型标签的条目行、搜索（输入时列表实时过滤且输入框保持焦点；被过滤掉的选中行会自动取消选中）、选中行的详情检查器（概述 / 参数 / 结果 / Schema / 计时），以及运行中的实时指标（时长、轮次、助手消息数、工具调用数）和随流式输出增长的实时行。

**输入区** — 多行输入框，支持图片附件（粘贴或拖拽）、`@` 工作区文件补全（单独输入 `@` 会列出当前活动工作区的顶层条目，继续输入 `/` 路径层级时候选不会消失）、`/` 斜杠指令与技能、按 provider 分组的模型选择器与思考等级，以及运行策略切换（完全权限 / 计划模式 / 只读模式）。中文输入法组字期间按 Enter 只确认候选词，不会误选补全或发送消息。没有文字或附件时发送按钮保持禁用。运行中按 Enter 会把消息加入队列，发送按钮变为停止按钮；演示模式下的排队消息也会按顺序真正执行；切换会话时会清空未发送的草稿。

**右侧工具面板（多标签）** — 默认打开「开始」面板：居中的工作区标志和四张启动卡片——工作区文件（Ctrl+Shift+F）、新建终端、会话信息、更多工具。打开工具会在右栏创建标签——**文件浏览**、**终端**、**会话信息**——带激活下划线、独立关闭按钮和 `+` 添加/切换按钮。标签超出一行时两端会出现圆形左右滑动按钮（到边缘时对应按钮禁用），新打开或选中的标签会自动滚动到可见位置。切换标签时各自状态保持不变：

- **文件浏览** — 文件夹树与工作区搜索的结合。绝对路径栏（点击复制）、刷新（保留已展开的文件夹）、上一级。文件夹带折叠箭头，单击行内展开 / 收起并懒加载子项，子级带缩进引导线；双击文件夹把它作为根目录打开。文件按类型显示彩色图标（JS/TS、JSON、HTML、Markdown、CSS、脚本、配置、图片等）。行悬停或键盘聚焦时右侧出现 `@` 按钮，用于插入 `@path` 引用。文件预览：点击文件会在独立的右栏标签中打开（标签标题为文件名，并沿用文件树同款彩色类型图标；每个文件一个标签，重复点击只聚焦已有标签），带有类型图标路径栏、大小/行数、刷新、带图标的复制路径 / 插入输入框操作和可滚动内容。常见文档格式会自动渲染：Markdown（标题、表格、代码块、链接）、JSON/JSONC（格式化与语法着色）、CSV/TSV 表格（最多显示 300 行 × 40 列）、HTML 使用禁用脚本的沙箱 iframe 预览、SVG 图片；可渲染格式带「渲染 / 源码」切换，普通文本和代码以带复制按钮的代码面板展示。加载与错误状态会显示对应状态图标，二进制或超大文件会在标签内给出明确的错误提示。搜索框基于缓存索引搜索整个工作区，并支持键盘操作：↑/↓ 选择结果，Enter 把 `@path` 插入输入框，Esc（或清空按钮）回到目录列表。`Ctrl+Shift+F` 打开该标签并聚焦搜索框。目录展开状态、搜索结果和文件预览标签都属于当前活动工作区，切换工作区时会自动重置。
- **终端** — 仿真实终端的交互面板，每个标签背后是一个持久 shell 会话。提示符（`cwd ❯`）内联在滚动历史中并实时跟随 shell 工作目录，`cd` / `pushd` 在命令之间保持生效。流式输出会解析 ANSI 颜色、回车覆盖（进度条）、退格与制表符。按键：↑/↓ 翻阅历史，Tab 补全 `PATH` 命令与工作区路径，`Ctrl+C` 中断正在运行的命令（杀掉 shell 进程树，下一条命令会在上次已知目录重新拉起 shell）或取消当前行，`Ctrl+L` 清屏，`Ctrl+A/E/U/K/W/D` 按 readline 习惯编辑当前行。命令运行期间仍可继续输入并 Enter 排队下一条；标签上显示运行中小圆点，工具栏状态显示队列数量。工具栏按钮可清屏和重启会话。尚未执行过命令的终端会在切换工作区时自动跟随到新工作区；已有历史的终端保留原 shell（可点击重启迁移）。
- **会话信息** — token / 成本 / 上下文磁贴，消息与工具调用计数，缓存读/写统计，模型 / 思考等级 / 工作区 / 连接等环境信息，以及快捷操作（导出 HTML、压缩上下文、重命名、设置）。

**其他** — 明暗主题（已保存的主题、界面字号和侧栏宽度会在首次绘制前生效）、界面字号（80–150%，本地持久化）、键盘焦点描边与减少动画偏好支持、`Ctrl+Shift+F` 文件搜索、`Ctrl+\`` 打开终端标签、`Ctrl+/` 聚焦输入框、`Ctrl+Alt+G` 重命名会话、`Ctrl+Alt+F` 分叉会话、`Ctrl+Alt+U` 切换未读标记、`Ctrl+Alt+A` 切换归档、会话导出 HTML（演示模式也会生成可下载的真实 HTML 文件）、上下文压缩、清空队列，以及基于 `get_commands` 的提示词模板/技能发现。深链接：`?rail=files|terminal|info` 直接打开对应标签，`?rail=none` 默认收起右栏。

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
| POST | `/api/session/restore` | `{paths}` 恢复会话 |
| POST | `/api/session/switch` | `{path}` — 必须位于会话目录内 |
| POST | `/api/session/rename` | `{name}` |
| GET | `/api/sessions?all=1` | 会话列表 |
| POST | `/api/compact` | 压缩上下文 |
| POST | `/api/export` | 将会话导出为 HTML（写入会话目录的 `exports/`） |
| GET | `/api/export/download?file=` | 以附件方式下载导出的 HTML |
| POST | `/api/demo/reset` | 重建演示代理（仅演示模式） |
| GET | `/api/files?path=` | 列出工作区目录 |
| GET | `/api/files/search?q=` | 基于缓存索引的路径搜索；返回 `{files, truncated}` |
| GET | `/api/files/content?path=` | 文本预览（≤ 600 KB） |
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

### 部署在云 VPS 上

**一键命令**（Debian/Ubuntu，已安装 Node.js >= 22.19）：

```bash
git clone https://github.com/UltraAIBrain/metis.git /opt/pi-web && cd /opt/pi-web && sudo bash deploy/vps-setup.sh --domain pi.example.com
```

脚本会克隆/更新仓库、创建 `piweb` 系统用户与工作区、生成持久化令牌（`/etc/pi-web/token`，权限 `0600`）、写入加固后的 systemd 单元与 Nginx 反代配置、启用服务并检查 `/api/health`。重复执行只会拉取更新，不会重置令牌。可用 `--dry-run` 预览、`--no-nginx` 跳过 Nginx，或用 `--port`、`--workspace`、`--user`、`--token-file`、`--pi-bin` 覆盖默认值；仓库内也可运行 `npm run deploy:vps -- --domain ...`。

建议只绑定回环地址，由 TLS 反向代理对外服务。systemd 示例（脚本生成的配置与之相同）：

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

先创建一次令牌文件并收紧权限：`install -d -m 700 /etc/pi-web && umask 077 && printf '%s\n' 'your-long-random-token' > /etc/pi-web/token`，然后用 `https://pi.example.com/?token=...` 登录。代理转发 `X-Forwarded-Proto: https` 后，令牌会从 URL 中移除并写入 `Secure` HttpOnly cookie。

Nginx 示例：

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
│   └── js/            app、actions、api、chat、trace、rail、terminal、sidebar、overlays、extensions、markdown、doc-preview、icons、store、util、context、boot-error、theme-init
├── package.json
└── tsconfig.json
```

前端使用原生 ES 模块，服务端通过 Node 的类型擦除直接运行 TypeScript。启动应用无需构建或安装依赖。开发时如需类型检查，首次执行 `npm ci` 安装开发依赖，然后运行 `npm run check`。

## 已知限制

- 每个服务实例只维护一个 pi 进程；切换会话使用 `switch_session`，而不是进程池。真实 pi 模式下，在另一个工作区新建会话会在该目录重启 pi，并恢复之前的模型与思考等级（原内存中的会话会先被关闭）；切到属于其他工作区的会话则留在同一个 pi 进程内，由它切换到该会话的目录。
- 对话视图在收到快照时会整篇重渲染，只对运行中的 live 消息做局部更新；超长会话（>1000 条目）仍可能变慢。轨迹视图只渲染最新 200 条匹配条目，更早的按需加载，泳道刻度尺会把条目合并成最多约 200 段。
- 运行中的思考/工具输出只存在客户端；服务端始终以 `get_entries` 为准。
- 扩展对话框（`confirm` / `select` / `input` / `editor`）可以在浏览器中应答；`setStatus` / `setWidget` 仍被忽略，pi 自身在 RPC 模式下的限制（`custom()` 等）依然存在。
- 文件搜索使用缓存索引（默认最多 200,000 项、10 秒 TTL）；超出上限的文件无法搜到，界面会给出截断提示。工作区更大时可调高 `PI_WEB_FILE_INDEX_MAX` 或调整 `PI_WEB_FILE_INDEX_TTL_MS`。
- 终端基于管道而不是 PTY：`vim`、`htop` 这类全屏交互程序以及需要控制台的程序无法工作，交互式行提示可能会吞掉哨兵行。`Ctrl+C` 会杀掉 shell 进程树（Windows 上通过 `taskkill /T /F`），下一条命令会在上次已知工作目录重新拉起 shell，因此环境变量改动不会在中断后保留。正常命令之间共享持久 shell 状态；关闭标签、重启会话，或超过限制（最多 16 个会话、空闲 30 分钟）都会杀掉 shell。Tab 补全最多返回 500 个候选，单条命令的输出保留最新 4,000 行。
- 正常启动必须连接 pi RPC。pi 进程意外退出时，服务会停止，请重新启动工作台。只有显式指定 `--demo` 或 `PI_WEB_DEMO=1` 才会进入演示模式。
- 服务以你的用户权限执行 shell 命令。访问令牌能保护远程访问，但它不是沙箱；需要真正隔离时请使用容器或虚拟机。
