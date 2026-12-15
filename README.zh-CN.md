# pi web 工作台

[English](README.md) | **简体中文**

面向 pi coding agent 的独立、零依赖本地 Web 界面。它在你的工作区中驱动 `pi --mode rpc`，把会话镜像成三栏工作台：左侧会话列表，中间对话与运行轨迹，右侧工具面板。

这是一个完全自包含的项目——不需要 pi 源码树、不需要构建步骤、也没有任何 npm 依赖。它对 pi 的唯一要求是有一个可运行的安装（`~/.pi/agent/bin/pi-launcher.js` 或 `PATH` 上的 `pi`）。

```
┌─────────────┬───────────────────────────────┬──────────────┐
│ 新会话       │  会话标题 · 模式 · 状态         │  开始          │
│ 会话/技能/插件│  对话 │ 轨迹                   │ 文件 终端 会话信息 │
│ 工作区 + 会话 │  流式消息 · 工具卡片 · 用量      │ 多标签工具面板  │
│             │  输入框 · 模型 · 权限 · 发送     │  环境信息      │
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

打开 <http://127.0.0.1:4321>。服务会持续运行在当前终端中，按 `Ctrl+C` 会干净地关闭 pi。

工作区默认取启动服务时所在的目录；也可以在任意目录通过 `PI_WEB_CWD` 指向其他项目。默认会为当前工作区续接最近的会话（`pi --continue`），没有可续接的会话时自动新建。会话、模型、技能与凭据都沿用 pi 已知的配置——如果这台机器还没用过 pi，请先运行 `pi` 并执行 `/login`。

没有 pi 可执行文件、没有凭据，或者只是想随便看看？运行脚本化的演示模式：

```bash
node src/server.ts --demo
# 或者：npm run demo
```

演示代理会发出与真实桥完全相同的 RPC 记录，所以所有视图都可以正常交互。

## 界面功能

**会话（左栏）** — 快捷操作、导航、工作区和 pi 持久化在 `~/.pi/agent/sessions` 下的 JSONL 会话。带相对时间、当前会话高亮，以及「仅当前工作区 / 全部工作区」范围切换。

**对话** — 流式助手输出、思考块、Markdown（标题、列表、表格、可复制的代码块），以及每次工具调用一张可折叠卡片，实时流式展示参数与输出。每轮底部显示时长、步骤、token 用量与时间戳；元信息行可展开查看模型 / 步骤 / token 明细。每条消息都可以复制、引用回输入框、跳转到轨迹，或查看原始 JSON。

**轨迹** — 只追加的会话条目日志：输入 / 模型 / 工具 / 上下文四泳道刻度尺、带类型标签的条目行、搜索、全文展开，以及运行中的实时指标（时长、轮次、助手消息数、工具调用数）。

**输入区** — 多行输入框，支持图片附件（粘贴或拖拽）、`@` 工作区文件补全、`/` 斜杠指令与技能、按 provider 分组的模型选择器与思考等级，以及运行策略切换（完全权限 / 计划模式 / 只读模式）。运行中按 Enter 会把消息加入队列，发送按钮变为停止按钮。

**右侧工具面板（多标签）** — 默认打开「开始」面板：文件浏览（Ctrl+P）、新建终端、会话信息、更多工具，以及当前会话计数与环境信息。打开工具会在右栏创建标签——**文件浏览**、**终端**、**会话信息**——带激活下划线、独立关闭按钮和 `+` 添加/切换按钮。切换标签时各自状态保持不变：

- **文件浏览** — 统一的工作区文件入口，把目录浏览与工作区搜索合在一起。绝对路径栏（点击复制）、刷新、上一级、带大小的目录列表、每行都有 `@引用`，以及文件预览：点击文件会在独立的右栏标签中打开（标签标题为文件名，每个文件一个标签，重复点击只聚焦已有标签），带有相对路径栏、大小/行数、刷新、复制路径 / 插入输入框和可滚动内容；二进制或超大文件会在标签内给出明确的错误提示。搜索框基于缓存索引搜索整个工作区，并支持键盘操作：↑/↓ 选择结果，Enter 把 `@path` 插入输入框，Esc（或清空按钮）回到目录列表。`Ctrl+P` 打开该标签并聚焦搜索框；你正在浏览的目录同时会成为终端的工作目录。
- **终端** — 工具栏显示 shell 名称（`cmd.exe` / `bash`）和清屏按钮；横幅显示当前目录；流式输出 stdout/stderr 与退出码；↑/↓ 翻阅历史；命令执行期间输入框锁定（即使切到别的标签，标签上也会显示运行中小圆点）。
- **会话信息** — token / 成本 / 上下文磁贴，消息与工具调用计数，缓存读/写统计，以及快捷操作（导出 HTML、压缩上下文、重命名、设置）。

**其他** — 明暗主题、`Ctrl+P` 文件搜索、`Ctrl+N` 新建会话、`Ctrl+\`` 打开终端标签、`Ctrl+/` 聚焦输入框、会话导出 HTML、上下文压缩、清空队列，以及基于 `get_commands` 的提示词模板/技能发现。深链接：`?rail=files|terminal|info` 直接打开对应标签，`?rail=none` 默认收起右栏。

## 与 pi 的通信方式

```
浏览器  ── HTTP + SSE ──►  src/server.ts  ── stdio 上的 JSONL ──►  pi --mode rpc
```

`src/pi-bridge.ts` 启动 pi，按严格 JSONL 分帧读取 stdout（仅 LF、UTF-8 解码），按命令 id 关联 `response` 记录，并把其余记录转发给 hub。hub 维护会话的权威视图，把 agent 事件翻译成 SSE 消息，并在每次运行结束后重新读取 `get_entries` / `get_session_stats` / `get_state`。

SSE 事件：`snapshot`（完整状态）、`agent`（pi 会话原始事件）、`metrics`（实时 tokens/秒与上下文用量）、`notice`（服务端消息）。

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
| POST | `/api/session/new` | 新建空会话 |
| POST | `/api/session/switch` | `{path}` — 必须位于会话目录内 |
| POST | `/api/session/rename` | `{name}` |
| GET | `/api/sessions?all=1` | 会话列表 |
| POST | `/api/compact` | 压缩上下文 |
| POST | `/api/export` | 将会话导出为 HTML（写入会话目录的 `exports/`） |
| GET | `/api/export/download?file=` | 以附件方式下载导出的 HTML |
| POST | `/api/demo/reset` | 重建演示代理（仅演示模式） |
| GET | `/api/files?path=` | 列出工作区目录 |
| GET | `/api/files/search?q=` | 基于缓存索引的路径搜索 |
| GET | `/api/files/content?path=` | 文本预览（≤ 600 KB） |
| POST | `/api/terminal` | 流式执行 shell 命令（NDJSON） |
| GET | `/api/log` | 服务端诊断日志 |

### 运行策略

pi 本身没有内置权限系统。Web 层增加了一套实用策略：

- **完全权限** — 不做额外限制，全部放行。
- **计划模式** — 在提示词前加一段指令，要求先给出方案。
- **只读模式** — 在提示词前加只读指令，并以 `403` 拒绝 `/api/terminal`。

它只是安全带，不是沙箱。需要真正隔离时请使用容器或虚拟机。

### 请求校验

服务是单用户的，没有登录机制。为了防止恶意网页通过浏览器驱动它：

- `Host` 头不是回环地址（`127.0.0.1`、`localhost`、`::1` 或配置的 `HOST`）的请求会返回 `403`（防 DNS 重绑定）。
- 携带跨站 `Origin`（或 `Sec-Fetch-Site: cross-site`）的浏览器请求会返回 `403`；`Origin: null` 同样拒绝。
- 请求体必须使用 `application/json`，其他内容类型返回 `415`。不带 `Origin` 头的非浏览器客户端（curl、脚本）只要发送 `Content-Type: application/json` 仍可正常使用。
- 工作区路径、终端工作目录与会话切换都会在 `realpath` 之后校验，防止符号链接逃逸；静态资源限制在 `public/` 内。

## 配置

| 变量 | 默认值 | 含义 |
| --- | --- | --- |
| `PORT` | `4321` | HTTP 端口 |
| `HOST` | `127.0.0.1` | 绑定地址（默认仅回环） |
| `PI_WEB_CWD` | 启动目录 | pi 操作的工作区 |
| `PI_WEB_PI` | 自动探测 | pi 可执行文件或 `cli.js` 的路径 |
| `PI_WEB_RESUME` | `1` | 设为 `0` 禁用启动时的 `--continue` |
| `PI_WEB_DEMO` | `0` | 设为 `1` 强制使用脚本化的演示代理 |
| `PI_WEB_SESSION_DIR` | `~/.pi/agent/sessions` | 会话存储根目录 |
| `PI_WEB_SHELL` | `cmd.exe` / `bash` | 终端工具使用的 shell |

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
│   └── js/            app、actions、api、chat、trace、rail、sidebar、overlays、markdown、icons、store、util
├── package.json
└── tsconfig.json
```

前端模块是原生 ES Module——无需打包器、无 npm 依赖。服务端通过 Node 的类型擦除直接运行 TypeScript，因此 `node --check`（或安装 TypeScript 后执行 `npm run check`）就是全部构建步骤。

## 已知限制

- 每个服务实例只维护一个 pi 进程；切换会话使用 `switch_session`，而不是进程池。
- 对话视图在收到快照时会整篇重渲染，只对运行中的 live 消息做局部更新。超长会话（>1000 条目）会明显变慢；下一步是虚拟列表。
- 运行中的思考/工具输出只存在客户端；服务端始终以 `get_entries` 为准。
- 扩展的 UI 请求（`confirm` / `select` / `input`）无法在 Web 界面中应答，会自动取消并弹出警告提示。
- 文件搜索使用缓存索引（最多 60,000 项、10 秒 TTL）；超出上限的文件无法搜到。
- pi 进程退出时，服务会回退到演示模式并且不会自动重连；重启服务即可重新连接。
- 服务没有鉴权且只绑定回环地址，并以你的用户权限执行 shell 命令。请不要暴露到网络。
