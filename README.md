# Metis

Metis 是一个极简编码代理的桌面客户端：可双击启动、看得见工具调用、能随时插话或回退。
取向是**少而正交的工具、极短的提示词、不替你做决定**——理念上致敬 pi（pi.dev）与 Claude Code，实现从零开始、与它们零代码依赖。

---

## 1. 核心职责

桌面端不新增代理能力，只负责把极简代理的运行模型"翻译"成桌面体验：

| 职责 | 说明 |
| --- | --- |
| 代理循环 | 调模型 → 执行工具 → 回填结果 → 继续，直到模型不再调用工具（或你按 Esc 中止） |
| 工具执行 | `read` / `write` / `edit` / `bash` / `task` / `ask` / `memory` / `skills` / `repomind` / `fetch` / `schedule` 十一个内置工具 + 插件工具，结果结构化回传 |
| 会话持久化 | 每会话一个 JSONL 追加文件，消息带 `parentId`，构成可回溯的**树** |
| 上下文构造 | 把树上的当前路径还原成 provider 需要的消息序列（OpenAI / Anthropic 两套协议） |
| 打断与插话 | 运行中可停止；追加消息可选**插话**（下一步注入）或**排队跟进**（任务结束后再提交，随时取回编辑） |
| 上下文压缩 | 状态栏实时显示上下文占用；接近上限时一键把当前分支总结成**摘要新分支**（原分支完整保留，可切回）；剩余 ≤10% 且正常收尾时可自动压缩（可关）；CLI 同款 `/compact` |
| MCP 接入 | 自研宿主连外部 MCP server（工具 / 资源 / 提示词，stdio / HTTP / SSE 三传输）；sampling 与 elicitation 反向请求经用户策略把关；项目级 `.metis/mcp.json` 只对确认过审批模式的项目加载 |
| 错误分类 | 认证 / 限流 / 网络 / 上下文超限 / 服务端，分别给出可读提示与重试策略 |
| 提供商档案 | 每家的 baseUrl、Key、模型缓存各自独立保存，切换厂商不会互相覆盖 |
| 会话级模型 | 每个会话记住自己的提供商与模型，互不影响；新会话继承全局默认 |
| 项目制 | 侧栏按**项目**分组：项目 = 一个目录 + 任意多条会话（`projects.json`，同目录唯一项目）；旧会话按工作目录自动归组 |
| 会话级目录 | 工作目录由项目决定，该项目下所有会话共用；无目录草稿首次发送时自动开 `projects/<guid>` |
| 草稿会话 | 项目内新会话先在内存里开草稿，发出第一条消息才落盘，不留空会话 |
| 模型发现 | 按协议调用服务商的 `/models` 接口读取可用模型名，失败时退回手动输入 |
| 状态与日志 | 流式文本、工具状态与进度、token 用量与会话成本估算（来自服务商 `pricing` 元数据）、`JSONL` 日志（按天轮转，保留 7 天） |

**边界很明确**：不做内置 todo。内置工具刻意保持少而正交；**当内置工具不够用时，正道是接 MCP server
（自研宿主，不引 SDK），而不是往内核加第 12 个工具**——外部工具命名空间化为
`mcp__server__tool`，sampling 与 elicitation 反向请求按用户策略把关，项目级配置有审批模式门控。
子智能体（`task`）与计划型子任务（`plan` 类型）
是当前仅有的"多代理"能力：子任务一次性派生、独立历史、汇报后即结束，不可再嵌套。

## 2. 典型使用场景

- **改一处代码**：`把 src/main.rs 里的重试改成指数退避` —— 代理会先 read，再 edit，diff 直接在卡片里展开。
- **查一个问题**：`这个项目为什么 npm run build 失败` —— 它会跑命令、读报错、继续验证，全程 bash 输出可见。
- **批量改造**：运行中按 Enter 追加"顺便把相关的测试也改一下"，不打断当前步骤，下一步自动带上新要求。
- **试错回退**：某一步跑偏了，在那条助手消息上点「分叉」，从该点开新分支继续，原分支完整保留，可以左右切换对比。
- **只查看不动手**：把工作目录指向一个只读目录，或者干脆不给写权限的仓库。

## 3. 技术选型

| 选择 | 依据 |
| --- | --- |
| **Electron** | 代理需要不受限的文件系统与子进程能力。Electron 主进程就是 Node，`fs`/`child_process` 直接用，不需要写两套 FFI；打包链成熟，一套 TS 覆盖全部三层。相比 Tauri 省掉 Rust 工具链与跨语言边界。 |
| **electron-vite** | 主进程 / preload / 渲染进程三段式构建开箱即用，开发时渲染层保留 HMR，主进程改动自动重启。 |
| **React + TypeScript** | 流式消息、工具卡片、分支切换都是典型的状态驱动 UI；严格类型让"事件 → 状态"的映射关系可验证。 |
| **零运行时依赖** | 主进程不引 openai/anthropic SDK，直接 `fetch` + 手写 SSE 解析。少一层版本约束，也便于对接任意 OpenAI 兼容网关（DeepSeek / Ollama / vLLM / 自建）。 |
| **自研轻量状态容器** | 全局只有一份状态，用 `useSyncExternalStore` 即可，不需要 Redux/Zustand。 |
| **JSONL 存储** | 追加写、崩溃不毁全量、人肉可读、便于事后排查；比 SQLite 更符合"会话就是一条消息流"的语义。 |

## 4. 项目结构

```
metis/
├── electron.vite.config.ts      # 三层构建配置
├── electron-builder.yml         # 打包配置（win/mac/linux）
├── tsconfig.node.json           # 主进程 / preload / scripts
├── tsconfig.web.json            # 渲染进程
├── scripts/smoke.ts             # 端到端冒烟测试（含假模型服务）
├── scripts/electron-smoke-main.cjs  # 真实 Electron 启动：窗口 / 沙箱 / preload / IPC
├── scripts/ui-e2e-main.cjs      # 真应用 UI 端到端：真主进程 + 假模型 + 真点击
├── scripts/make-icon.cjs        # 由 icon.svg 渲染 png / 多尺寸 ico
├── build/                       # 打包资源：icon.svg / icon.png / icon.ico
└── src/
    ├── cli/                     # 终端版（npm run metis），与桌面版共用 agent 核心
    │   ├── index.ts             # 入口：--help / --version 快路径（不加载内核）+ 动态加载 REPL
    │   ├── repl.ts              # REPL / 无头模式（--print、--json、--rpc）/ 事件渲染 / 队列
    │   ├── format.ts            # 纯格式化：TTY 着色、控制字符清洗、折行与截断
    │   ├── slash.ts             # 斜杠命令表 + Tab 补全 + 命令菜单
    │   ├── login-presets.ts     # /login 开箱预设（codex OAuth / zai / deepseek…）
    │   └── prompt-templates.ts  # prompts/*.md 模板 → 斜杠命令（$1 / $@ 参数展开）
    ├── shared/                  # 主/渲染共享的领域类型与 IPC 通道名
    │   ├── types.ts
    │   ├── ipc.ts
    │   ├── providers.ts         # 6 个提供商预设 + baseUrl 识别（host + 路径）
    │   ├── model-catalog.ts     # 模型参数兜底表（上下文 / 最大输出 / 输入模态）
    │   └── chart.ts             # chart 围栏的解析与几何计算（→ 内联 SVG）
    ├── main/                    # 主进程：唯一有系统权限的地方
    │   ├── index.ts             # 生命周期、窗口、单实例、托盘
    │   ├── ipc.ts               # IPC 收口与参数校验
    │   ├── context.ts           # 服务单例装配 + safeStorage 加密
    │   ├── config.ts            # 配置读写、档案管理、API Key 加解密、v1 迁移
    │   ├── models.ts            # 按协议读取服务商的 /models 模型列表
    │   ├── oauth.ts             # OpenAI OAuth：PKCE + 本地回环回调 + token 续期
│   ├── plugins.ts           # 插件宿主：清单、安装、启停、PreToolUse / afterTool 钩子
│   ├── mcp.ts               # 自研 MCP 宿主：stdio / HTTP / SSE 三传输、OAuth、sampling / elicitation
│   ├── mcp-elicit.ts        # MCP elicitation 表单桥（schema → 字段、超时回收）
│   ├── project-approval.ts  # 项目审批模式（manual / auto / full）与项目资源门控
│   ├── atomic-write.ts      # tmp + fsync + rename 原子写（临时名带 pid，双端共存安全）
│   ├── file-lock.ts         # 跨进程文件锁（mkdir 占锁 + Atomics.wait 自旋）
│   ├── github.ts            # GitHub 仓库 zip 下载 + URL 解析（含子目录）
    │   ├── zip.ts               # 最小 zip 读取器（不引三方依赖）
    │   ├── projects.ts          # ProjectStore：projects.json、同目录唯一项目、旧会话按 cwd 归组
    │   ├── attachments.ts       # 附件暂存、类型/大小上限、请求期校验
    │   ├── workspace.ts         # 面板：git 变更 / diff / 目录树 / @ 引用搜索
    │   ├── preview-server.ts    # HTML 预览：仅回环的静态服务器（随机 token + 路径守卫）
    │   ├── term.ts              # 面板内嵌终端：会话级持久 shell、UTF-8/GBK 解码
    │   ├── scheduler.ts         # 定时任务：cron 解析与 prompt 注入
    │   ├── session-search.ts    # 跨会话全文检索
    │   ├── trajectory.ts        # 消息 → 回合/工具往返的轨迹聚合
    │   ├── trajectory-md.ts     # 轨迹 → Markdown 报告
    │   ├── tray-icon.ts         # 托盘图标：SDF 逐像素绘制的小尺寸 ICO
    │   ├── logger.ts            # JSONL 日志 + 按天轮转
    │   ├── paths.ts             # 数据目录
    │   ├── menu.ts              # 原生菜单
    │   └── agent/               # 纯 Node，不依赖 Electron，可单独测试
│       ├── runner.ts        # 代理循环 / 队列 / 中断 / 子智能体 / 上下文压缩
│       ├── compaction.ts    # 压缩管线：序列化 / 文件操作提取 / 自动压缩切点
│       ├── session.ts       # JSONL 会话树：append / fork / switchBranch / clone / 标签
    │       ├── prompt.ts        # 极简提示词 + AGENTS/SOUL/USER/记忆/技能/插件注入
    │       ├── memory-store.ts  # MEMORY.md 读写、检索式注入、图谱与全息出处
    │       ├── sanitize.ts      # 补齐未配对的 tool_use / tool_result
    │       ├── stuck-guard.ts   # 空转检测：同参数同结果 / 连续失败 / 交替 → 只提醒
    │       ├── budget-guard.ts  # 上下文预算提醒（对齐 Codex RolloutBudget）
    │       ├── diff.ts          # 行级 diff（给 edit 用）
    │       ├── errors.ts        # 错误分类与用户提示
    │       ├── tools/           # 11 个内置工具 + 路径守卫
    │       │   ├── index.ts     # 规格表 / 执行 / 按子智能体类型裁剪
    │       │   ├── util.ts      # resolveInside 路径守卫 + 参数校验
    │       │   ├── read.ts  write.ts  edit.ts  bash.ts  task.ts
    │       │   └── memory.ts  skills.ts  repomind.ts  fetch.ts  ask.ts
    │       └── providers/       # openai / anthropic / responses 流式适配 + 重试
    │           ├── index.ts     # createProvider + streamWithRetry
    │           ├── sse.ts       # SSE 解析、空闲看门狗、HTTP 错误分类
    │           └── types.ts     # StreamRequest / 模型能力判定
    ├── preload/
    │   ├── index.ts             # contextBridge 暴露的窄接口
    │   └── index.d.ts
    └── renderer/
        ├── index.html
        ├── main.tsx
        ├── App.tsx
        ├── store.ts             # 单一状态源，事件驱动（含草稿会话）
        ├── util.ts              # baseName / timeAgo / hasStarted
        ├── styles/              # 按区域拆分的样式，index.css 汇总
        │   ├── base.css         变量、重置、布局
        │   ├── sidebar.css      侧栏与会话列表
        │   ├── topbar.css       顶栏、模型切换、目录控件
        │   ├── messages.css     消息区、Markdown、工具卡片
        │   ├── composer.css     输入区与状态栏
        │   ├── overlays.css     空状态、对话框、Toast、动画
        │   └── plugins.css      插件管理
        └── components/
            ├── Sidebar.tsx      Composer.tsx     StatusBar.tsx
            ├── MessageList.tsx  MessageItem.tsx  ToolCard.tsx
            ├── Markdown.tsx     DiffView.tsx     AskDialog.tsx
            ├── MessageNavigator.tsx  McpElicitDialog.tsx
            ├── SessionDir.tsx   SessionModelPicker.tsx  SessionThinking.tsx
            ├── StartScreen.tsx  Toasts.tsx      SidePanel.tsx
            ├── panel/                       # 面板内嵌视图
            │   ├── BrowserPane.tsx          <webview> 浏览器（多选项卡）
            │   ├── FilesPane.tsx            目录树 / diff / 会话产物
            │   ├── TerminalPane.tsx         内嵌终端
            │   └── TracePane.tsx            运行轨迹检查器
            ├── SettingsDialog.tsx           # 外壳：页签 + 保存
            └── settings/                    # 设置面板内部
                ├── useModelDrafts.ts         草稿状态与模型读取
                ├── draft.ts                  Draft / toPatch / freshness
                ├── ModelPicker.tsx           可搜索的模型选择器
                ├── GeneralTab.tsx ModelsTab.tsx
                └── PluginsTab.tsx RuntimeTab.tsx SchedulesTab.tsx
```

## 5. 依赖清单

**运行时**：无（全部逻辑走本地代码 + 原生 `fetch`）。

**开发/构建**：`electron` `electron-vite` `electron-builder` `vite` `@vitejs/plugin-react` `react` `react-dom` `typescript` `@types/*` `tsx`。
`postject` 作为 devDependency 引入，仅 `npm run dist:cli`（打终端版单文件 exe）用到。

## 6. 运行 / 构建 / 打包

```bash
npm install

npm run metis         # 终端版（纯 Node REPL，与桌面版共用全部核心；--print/--json/--rpc 可无头跑）
npm run dev        # 开发模式（渲染层 HMR）
npm run build      # 编译到 out/
npm start          # 以生产产物启动（本地预览）
npm run verify     # 一键验证：typecheck → build → smoke → smoke:electron → smoke:ui
npm run smoke      # 端到端冒烟测试（主进程领域逻辑，无需真实 API Key）
npm run smoke:electron  # 真实 Electron 启动：窗口 + 沙箱 + preload + IPC
npm run smoke:ui   # 真应用 UI 端到端：真主进程 + 假模型服务 + 真点击（需先 build）
npm run typecheck  # 主进程 + 渲染进程类型检查
npm run icon       # 由 build/icon.svg 重新生成 png / ico / 尺寸检视表

npm run pack       # 免安装目录（release/win-unpacked）
npm run dist:win   # Windows NSIS 安装包
npm run dist:mac   # macOS dmg
npm run dist:linux # Linux AppImage
npm run dist:cli   # 终端版单文件 exe（release-cli/metis.exe，Node SEA）
```

终端版有两种"装起来"的方式，按要不要依赖 Node 选：

| 方式 | 命令 | 产物 | 要求 |
| --- | --- | --- | --- |
| 全局命令（推荐自用） | `npm link` | `metis` / `metis.cmd` / `metis.ps1` shim | 本机有 Node ≥ 20；改完源码 `npm run build` 即生效 |
| 独立 exe（分发用） | `npm run dist:cli` | `release-cli/metis.exe`，约 90MB | 无需目标机装 Node |

`dist:cli` 用 esbuild 把 `src/cli/index.ts` 重新打成**单文件** CJS（electron-vite 的产物会把
共享模块拆进 `out/main/chunks/`，SEA 只收一个文件），再经 `--experimental-sea-config` 生成
blob 并注入 `node.exe`。Windows 上会先尝试 `signtool remove /s` 摘签名，找不到就跳过并提示。
体积大是因为塞进了整个 Node 运行时——这正是"极简"要付的代价，自用没必要。

> Electron 二进制默认从 GitHub 下载。网络较慢时可临时指定镜像：
> `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm install`
>
> 如果 npm 在解析 `electron-builder` 的预发布依赖时报 `Invalid Version:`，
> 改用嵌套安装策略即可：`npm install --install-strategy=nested`。
>
> `electron-builder` 打包时会下载 `winCodeSign`（用于写 exe 图标与版本信息）。GitHub releases 不通时用：
> `ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ npm run pack`
>
> 打包注意：某个 `release*/win-unpacked` 目录一旦被启动过，Windows 上它的 `app.asar`
> 可能被索引/杀软长期占用，导致再次打包时报 `cannot access the file`。
> 重启机器后删掉旧的 `release*` 目录再打包即可。
>
> 若**确认没有运行中的实例**、`app.asar` 仍报「正由另一进程使用」（安全软件扫 `.asar` 时就是这样，
> 连刚打出来的那份也会被锁），换一个输出目录即可绕开旧目录：
> `npx electron-builder --win nsis -c.directories.output=release-next`，再把
> `release-next/*.exe` 覆盖回 `release/`。旧目录等重启后再清。

## 7. 配置

首次启动只有起始页，点「新建项目」选一个目录即可开始；其余配置在「设置」里，落盘于 `config.json`。

| 字段 | 说明 |
| --- | --- |
| `lastCwd` | 上次选过的目录，只作为选择器的默认位置；真正的工作目录记录在会话里 |
| `activeProfileId` | 当前使用的提供商档案 |
| `profiles[]` | 每个档案：`id` / `label` / `protocol` / `baseUrl` / `apiKey` / `models`（缓存） |
| `model` | 全局默认模型；首次启动为空，由你从候选列表里选（不预置任何模型名） |
| `profiles[].models[]` | 模型缓存，含 `contextWindow` / `maxOutput` / `inputs` 与来源（`api` 或 `catalog`） |
| `temperature` | 采样温度 |
| `shell` | bash 工具实际使用的 shell（Windows 默认 PowerShell） |
| `thinking` | 新会话的默认思考强度：`low` / `high` / `max`（默认 `high`）；会话可在顶栏单独覆盖 |
| `maxTokens` | 输出上限；`0`（默认）= 自动跟随模型自身上限，推理模型的思考也计入 |
| `autoCompact` | 剩余上下文 ≤10% 且回合正常收尾、队列空时自动压缩成摘要分支（默认开；设置 → 运行 可关） |
| `mcpSampling` | MCP server 反向采样策略：`ask`（默认，弹完整预览确认）/ `always` / `never` |
| `previewAutoOpen` | 工具写出 `.md` / `.html` / 图片时的界面反应：`off` 不提示 / `prompt`（默认）只在工具卡片给「在面板中预览」/ `auto` 仅对模型显式标记 `present=true` 的产物自动展开面板并定位 |

项目**审批模式不属于全局配置**：每个项目在输入框下方单独选择（手动审批 / 自动审批 / 完全访问），
存 `trust.json`，互不影响；**没有保存过时默认完全访问**（见 7.5）；含项目级资源却从未确认过的项目，
首次运行时先弹一张确认卡再决定加载。

`apiKey` 用系统密钥加密（Electron `safeStorage`），渲染进程永远看不到明文；
若系统密钥不可用会退化为本地混淆，并在设置里如实标注。也支持环境变量兜底：
`OPENAI_API_KEY` / `ANTHROPIC_API_KEY`。

旧版（v1，只有 openai / anthropic 两个槽位）的 `config.json` 会在首次加载时自动迁移为档案结构，原有 Key 与模型选择保留。

### 7.1 模型服务

「设置 → 模型服务」是一个**提供商列表** + 地址 + Key + 模型：

| 条目 | 协议 | Base URL |
| --- | --- | --- |
| `openai-codex` | Responses | `https://chatgpt.com/backend-api/codex` |
| `kimi` | OpenAI 兼容 | `https://api.moonshot.cn/v1` |
| `kimi-coding` | Anthropic | `https://api.kimi.com/coding` |
| `zai` | OpenAI 兼容 | `https://api.z.ai/api/paas/v4` |
| `zai-coding` | Anthropic | `https://api.z.ai/api/anthropic` |
| `deepseek` | OpenAI 兼容 | `https://api.deepseek.com` |

- **OpenAI Codex 用 ChatGPT 订阅登录（OAuth，无需 API Key）**：选 `openai-codex` 后点「用 ChatGPT 账号登录」，
  浏览器完成授权即接入（PKCE + 本地回环回调，token 加密存在本机、过期自动续期）。
  该后端走 **Responses 协议**（`/responses`），消息与工具调用会自动映射。
  终端版对应命令：`/login`、`/logout`。

- **不预置任何模型名**：候选一律运行时从 `GET {baseUrl}/models`（Anthropic 为 `/v1/models`）拉取，读取后由你手动选一个；因此换新模型不需要改代码。
- **自动识别**：选中条目会填好地址与协议；直接把地址粘到 Base URL 里也会反查。`kimi-coding` / `zai-coding` 与各自的开放平台**同域不同路径**，靠路径区分；路径里含 `/anthropic` 的一律按 Anthropic 协议处理。
- **手填兜底**：接口 404 / 网关禁用 / 需要接入点 ID 时，可直接在模型搜索框输入后回车。
- 「＋ 添加自定义端点」可加任意 OpenAI 兼容或中转地址，可加多个。
- 环境变量登录仍可用：`OPENAI_API_KEY` / `ANTHROPIC_API_KEY`。
- **凭据绑定端点**：档案换协议或 Base URL origin 时，已存的 Key / OAuth / 模型缓存会被清空——
  改地址后需重新登录；「读取模型列表」复用凭据前同样做协议 + origin 校验，不会把凭据转发到任意主机。

### 7.2 会话级模型

模型选择是**两层**的：

| 层级 | 在哪里改 | 作用范围 |
| --- | --- | --- |
| 全局默认 | 设置 → 模型服务 → 默认模型 | 只影响之后新建的会话 |
| 会话绑定 | 顶栏 `提供商 · 模型` 按钮 | 只影响当前会话之后的请求 |

新建会话时会把自己的 `profileId` + `model` 写进会话 meta，所以之后再改全局默认，已有会话的设置不会被悄悄改掉。
顶栏切换器左侧选提供商、右侧选模型（也可直接输入模型名回车绑定）；运行中切换会提示「下一条消息生效」——当前这一步不会被打断。

**工作目录属于项目，比以前更彻底**：项目 = 一个目录 + 任意多条会话，记录在 `projects.json`
（同一目录只会有一个项目），没有全局工作目录；旧会话首次启动时按工作目录自动归组。

- 「新建项目」（`Ctrl+N`）先选目录，项目记录立即落盘；**会话**仍是草稿制——发出第一条消息才创建会话文件；
- 「在当前项目新建会话」（`Ctrl+Shift+N`）在同一目录下再开一条会话草稿，同项目可开任意多条；
- 无目录的临时草稿仍可用：第一次发送消息时自动在 `~/.metis/projects/<guid>` 下开目录；
- 目录显示在**会话窗口顶栏**（`📁 目录名`）；项目会话的目录由项目统一管理、**锁定不可改**
  （主进程同样拒绝越权请求）——历史消息里的相对路径指向该目录，中途切换只会让上下文失效；
- `lastCwd` 只是选择框的起始位置，不参与任何路径解析；
- 侧栏是**项目分组树**：项目行可折叠、重命名、在资源管理器打开；删除项目前会校验其下没有会话；
  没有归属的旧会话进「未归档」组。
- 会话卡片右键菜单：**重命名任务**（行内编辑，回车保存）、**克隆为独立会话**（复制当前分支，含标签，记录来源）、
  **从资源管理器中打开**、**导出轨迹（Markdown / JSON）**、**置顶任务**（置顶排在列表最前，带图钉标记）、**删除会话**；
  项目行右键：新建会话 / 重命名 / 打开目录 / 删除空项目。
- **运行轨迹**（仿 agent harness 的 trajectory）：把会话聚合成「回合 → 模型响应 → 工具往返」的
  线性结构，每回合带步数 / token / 耗时统计；右键可导出 **Markdown**（人类可读报告，工具调用带
  命令与观察）或 **JSON**（机器可读完整结构）。状态栏实时显示本会话累计的步数与 token。
- **子智能体**（`task` 工具）：模型可派生子 agent 独立完成自包含子任务（探索代码、跑测试并汇总、
  跨文件搜索）。子 agent 有独立消息历史（看不到主对话）、共用工作目录与模型、随主任务中止而中止；
  过程单独落盘，只把文本汇报作为工具结果写回父会话；**不可再嵌套派生**。工具卡片显示
  「N 步」徽标（步数 / token / 耗时），轨迹里同样带统计。
  同一轮里的多个 task 调用**并行执行**（混合轮次仍串行以保证文件操作可预测）；
  子任务执行期间界面实时显示它正在跑的工具（进度事件只喂 UI，不进历史）。
  三种子类型：`general`（全工具）/ `explore`（只读调研）/ `plan`（产出实施计划）——只读类型
  不提供 write/edit/bash/memory/skills，执行时也按该子任务的工具白名单校验；插件工具不进子任务。
  `general` 仍可执行 bash 和修改文件。每个子任务的完整过程落盘到
  `sessions/<id>.subagents.jsonl`（回放时工具输出按 8KB 截断），
  轨迹 JSON 导出按 taskCallId 关联（`subProcesses` 字段，只含当前分支的调用），
  Markdown 导出末尾带「子任务过程」回放段，删除会话时一并清理。

- **记忆系统**（`memory` 工具 + 全局 MEMORY.md，参考 Claude Code auto memory / Codex AGENTS.md，
  并扩展了 **MemoryGraph** 记忆图谱、**Hermes 式全息上下文**、**检索式注入**与**主动 nudge**）：
  - 分层：项目层 `AGENTS.md`（工作目录里，手动/模型维护，已有）→ 用户层 `~/.metis/USER.md`
    （用户画像：这个用户是谁、习惯怎么协作；`memory scope=user` 维护，全量注入）→
    全局层 `~/.metis/MEMORY.md`（项目/世界知识，模型自主维护）→ 会话历史（JSONL，自动）。
  - `memory(action, scope?)`：`read` / `append`（自动带日期）/ `rewrite`（精简）；
    `scope=user` 三个动作操作 USER.md（上限 4000 字符）。
  - **检索式注入**：记忆文件不超 8000 字符时整份注入；超限后不再粗暴截尾，而是按
    **当前消息分词检索**（拉丁整词 + CJK 二元组，词频倒排打分，稀有词权重更高）
    取最相关的 10 条 + 最新 5 条注入，图一跳邻居同样参与。文件上限 16000。
  - **主动 nudge**：一轮任务用过工具但全程没写任何记忆/技能时，下一轮 system prompt
    温和提醒一次（只提醒一次，不唠叨）——解决"全靠模型自觉、实际上从不记"的问题。
  - 提示词规则第 10 条指明记什么：用户长期偏好（进 USER.md）、需要自己摸索出的约定、
    可能复发的坑；**不记**单次任务细节。并行子任务不带 memory/skills 工具（并发写会交错）。
  - 设置 → 通用 显示记忆文件位置；原子写（tmp + rename）。
  - **MemoryGraph**：条目自动分配 id（`m1`、`m2`…），`link` 动作用关系边把两条记忆连起来
    （存 `memory-graph.json`，上限 500 条边）；`related` 召回时分词打分 + 图一跳扩展——
    直接命中的条目会把它的邻居也带出来。
  - **全息上下文**：每条记忆 append 时自动记录来源（会话 id、工作目录、时间，存
    `memory-holo.json`）；`related` 召回结果附带这些出处。rewrite 精简时自动清理失效条目的图与全息。

- **技能自创**（`skills` 工具，agent 的过程记忆，agentskills.io 风格）：
  模型把可复用的过程（环境搭建步骤、发布清单、排障套路）写成 `~/.metis/skills/<id>/SKILL.md`
  （frontmatter 一行描述 + markdown 正文），system prompt 只注入**一行索引**、正文按需 `read`——
  技能多了也不烧 token。规则 11：开工前查索引，有匹配就先读再照做；做完发现技能不对就改进它。
  纯文本过程说明，不是可执行代码。
  **设置 → 技能** 提供同一批文件的可视化管理：列表（描述 / 字数 / 更新日期）、
  新建并编辑、全文编辑（描述 + 正文，12,000 字符上限）、删除（两步确认）——
  模型写的你能改，你写的模型也能用（格式与 agent 工具完全兼容）。

- **人格文件 SOUL.md**：`~/.metis/SOUL.md` 存在即注入 system prompt（口吻、称呼、回复风格）；
  设置 → 通用 →「编辑人格文件」创建并打开（首次给注释模板）。留空/删除即恢复默认风格。

- **fetch 工具**（agent 侧网页阅读）：GET 一个 http(s) 地址返回正文文本——HTML 剥标签/脚本/样式、
  解码实体、提取标题；只读、无 cookie、20s 超时、400KB/30k 字符双上限。
  给模型看文档、changelog、报错解释用；交互式浏览仍在面板里。
- **ask 工具**（结构化提问）：请求有歧义或需要用户拍板时，模型给出问题 + 2–4 个候选，
  界面弹出选择卡片（可"其他…"自行输入），答案作为工具结果回填；超时 10 分钟，中止即取消。
  终端版没有卡片，改为命令行输入：打印问题与编号候选，下一行输入编号即选中、输入别的文字即自由回答。
  不用于模型自己能查到答案的问题。
- **定时任务**（设置 → 自动化）：cron（本地时区 5 段，支持 `*/n`、区间、列表，dom/dow 同时受限按 OR）
  到点把一条 prompt 注入指定会话——任务在跑就是排队插话，空闲则立即开跑。
  存 `schedules.json`，30s 粒度轮询 + 分钟去重；会话被删则任务自动停用。操作即时生效。
  **会话内也可直接对话管理**（`schedule` 工具）："每天早上9点检查邮件"这类请求模型会直接创建
  （list / create / update / delete，含启停）；任务绑定当前会话，update/delete 只对本会话的任务生效，
  跨会话管理走设置页。
- **跨会话检索**：起始页搜索框扫最近 50 个会话的消息全文（复用记忆分词，命中至少一半查询词），
  按相关度排序、单会话最多出 4 条，点结果直接进入会话。
- **内联图表（```chart 围栏）**：助手回复里的 ```chart 代码块（JSON：type bar/line + labels + values）
  直接渲染成 SVG 柱状/折线图（Gen UI 轻量版），坏数据自动回退为普通代码块。

- **RepoMind**（`repomind` 工具，工作目录的轻量知识图谱）：递归扫描源码（跳过 node_modules 等，
  3000 文件封顶）建索引——文件清单、import/require 依赖边、顶层符号定义。
  `stats`（语言分布 / 最大文件 / 依赖热点）、`deps`/`usedby`（正反向依赖）、
  `symbol`（符号定位）。索引缓存按目录，`rebuild` 在大重构后显式重建。
  比 grep 更结构化地回答「谁引用了 X」「Y 定义在哪」。
- 助手消息的 Markdown 自己解析（不引三方库、不用 innerHTML）：标题、有序/无序列表（含嵌套）、
  引用、表格（含对齐）、分隔线、代码块（语言标签 + 复制）、链接 / 图片 / 粗体 / 斜体 / 删除线 / 行内代码，
  且 `snake_case_name` 这类标识符不会被误判成斜体。链接只放行 `http(s)` / `mailto`。
- **消息导航轨**：消息区右缘为每条用户消息画一根刻度，悬停弹出预览（最终回复摘要或「执行了 N 个工具」），
  点击平滑回跳；滚动时高亮当前位置。
- **消息尾注与标签**：最终回复带时间与模型尾注，可一键复制；`#标签` 给关键节点打书签
  （存会话 meta，克隆会话时一并带走）。
- **排队跟进（follow-up）**：运行中 `Alt+Enter` 把消息排成「本条任务结束后再提交」，`Alt+↑` 随时取回编辑器；
  任务正常结束自动开跑下一条，中止 / 出错则暂停等放行（CLI 对应 `/queue`）。
- **成本估算**：`/models` 返回 OpenRouter 风格 `pricing` 元数据时，状态栏按会话累计 token 估算 `≈$` 成本
  （仅依据服务商元数据，不含缓存计价细节）。

**会话仍是草稿制**：项目内新建会话只在内存里开草稿（顶栏显示「未命名会话」，侧栏不出现条目），
发出第一条消息时才落盘创建，之后再刷新侧栏——所以不会留下一堆发过 0 条消息的空会话；
草稿阶段绑定的模型会一并写进会话 meta。项目记录本身在选完目录后立即创建。

### 7.3 插件

「设置 → 插件」可以手动安装、启用/停用、卸载。一个插件就是一个目录：

```
~/.metis/plugins/web-tools/
├── plugin.json     # { "name", "version", "description", "main" }
└── index.js        # module.exports = { instructions?, tools? }
```

```js
module.exports = {
  instructions: '需要外部资料时用 fetch_text 抓取网页。',
  tools: [{
    name: 'fetch_text',
    description: '抓取网页并返回纯文本',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    async run(input, ctx) {
      const res = await fetch(input.url, { signal: ctx.signal })
      return { content: await res.text() }
    }
  }]
}
```

- `ctx` 提供 `{ workspace, signal, log, resolve(p) }`；`resolve()` 自带路径守卫，只能解析到本项目目录内。
- 工具名需匹配 `^[a-z][a-z0-9_]{1,40}$`，与内置 `read/write/edit/bash` 冲突时内置优先。
- 插件注册的工具会一起进入模型可用的工具清单；`instructions` 会追加到系统提示词末尾。
- 安装方式：选插件文件（`plugin.json` / `.js`）或整个目录；也可以把文件夹直接丢进 `~/.metis/plugins`，再点「重新加载」。
- **PreToolUse 钩子**：插件可导出 `hooks.beforeTool({ tool, input })`，在**每次**工具执行前裁决——
  `deny` 拦截并说明原因、`modify` 改写参数（后一个插件看到改后的）、返回空视为放行。
  钩子异常按放行处理（fail-open，审计插件故障不卡死代理）。适合做写操作审计、危险命令拦截。
- **afterTool 钩子**：插件还可导出 `hooks.afterTool({ tool, input, result })`，在工具执行成功后
  增量改写 content / isError / meta（脱敏、审计），链式传递、异常按「不改写」fail-open；
  改写后的内容才参与后续的空转 / 预算判断。被 `deny` 拦截的调用不触发 afterTool。
- 插件工具的 `ctx` 另提供 `progress(text)`：长任务上报一行进度（`tool_update` 事件，只进 UI 不落盘）。
- **从 GitHub 在线安装**：粘贴 `https://github.com/owner/repo` 即可，也支持 `/tree/分支/子目录` 定位 monorepo 里的子包。
  实现上直接下 `codeload` 的 zip（默认分支经 API 解析，失败回退 `main`/`master`），用自带的最小 zip 读取器解包，不引第三方依赖。
- 单个插件加载失败只会降级它自己（界面上标红原因），不影响主流程。

> **安全边界**：插件是本地 JS，由主进程 `require` 执行——安装即等于在你的机器上运行它。
> 应用不做沙箱，只装你信任来源的插件。

### 7.4 MCP

自研 MCP 宿主（不引 SDK）。用户级配置 `~/.metis/mcp.json` 始终加载；项目级 `<cwd>/.metis/mcp.json`
**只对确认过审批模式的项目加载**（见 7.5）——仓库里的配置不该在没有任何同意的情况下启动进程。
stdio server 以独立进程组启动，重载与退出时终止整棵进程树（`npx` / `uvx` 包装器不会留下孤儿）：

```json
{ "mcpServers": { "demo": { "command": "node", "args": ["server.js"] } } }
```

- **三种传输**：stdio（本地子进程）、streamable HTTP、旧版 HTTP+SSE，自动协商；
- **工具命名空间**：server 的工具以 `mcp__server__tool` 进入工具清单；另为每个 server 自动生成
  `list_resources` / `read_resource` / `list_prompts` / `get_prompt` 辅助工具；
- **sampling（server 反向采样）**：按 `mcpSampling` 策略处理——`ask`（默认）弹出完整消息预览由你确认，
  `always` 直接放行，`never` 拒绝；
- **elicitation（server 向你讨表单）**：桌面端弹一次性表单（必填校验、可整体拒绝），
  终端版逐字段顺序填写（enum 给编号选择，输入「取消」整体拒绝）；9 分钟无响应自动作废；
- **OAuth**：HTTP server 的 token 用 safeStorage 加密存 `mcp-tokens.json`（含 tokenEndpoint，过期自动刷新）；
  **授权是显式用户动作，不在请求路径里**：401 时建立非阻塞授权会话（run 继续跑），
  设置 → MCP 页签展示授权链接 + 「我已完成授权」按钮；
- **反向请求按连接归属会话**：sampling / elicitation 投递给发起连接的会话，多会话并行不再串台；
- **设置 → MCP** 独立页签（与插件分离）：每个 server 的传输 / 工具数 / 工具名列表 / 连接错误 /
  授权链接，可整体重载；单个 server 失败只降级它自己，不影响主流程。

### 7.5 项目审批模式与提示模板

- **项目审批模式**（输入框下方 chip，按项目独立保存，互不影响）：
  - **手动审批**：危险命令逐条确认；`rm` / `sudo` / 解释器入口等红线永不写入 allowlist。
  - **自动审批**：可判定的危险命令直接执行，红线命令与含重定向/替换的不可判定命令仍询问。
  - **完全访问**：不经审批，直接在本机运行（chip 显示警示色）；敏感文件 deny-read 仍不放开。

  每个项目独立保存；**没有保存过时默认完全访问**。含项目级资源（`AGENTS.md`、`.metis/prompts`、
  `.metis/skills`、`.metis/mcp.json`）却没确认过的项目，**首次运行先用一张确认卡问你**：
  加载并手动审批 / 加载并完全访问 / 本次不加载。确认即保存审批模式，之后不再询问
  （同时记下 `.metis/mcp.json` 的内容指纹，该文件之后新增或变化会重新询问）；
  拒绝或没有提问通道（`--print` / `--rpc` 等无头模式）时本次不加载项目资源，bash 按手动审批兜底。
  chip 在未确认时显示「待确认」，选择任一模式即确认。
  per-目录决定存 `trust.json`（v1 的 `true` 读取时迁移为手动审批；`false` 被丢弃——含资源的项目
  下次运行会重新询问，而不是静默放行）。
  终端版用 `/trust manual|auto|full|reset`（`reset` 清掉决定、下次运行重新询问；旧参数 `allow` / `deny`
  都按手动审批处理）。敏感文件读取策略仍由设置 → 运行控制，不随审批模式升级。
- **提示模板**：`~/.metis/prompts/*.md` 与项目 `.metis/prompts/*.md` 各自变成一条斜杠命令
  （项目模板覆盖同名用户模板，项目模板需项目设置了审批模式）。frontmatter 支持 `description` / `argument-hint`；
  参数展开 `$1`、`$@`、`$ARGUMENTS`、`${1:-默认值}`。模板就是纯文本提示词，适合固化常用任务开头。

**数据目录**（统一在 `~/.metis`，三平台一致）

```
~/.metis/
├── config.json                 # 全局默认（模型偏好、参数、窗口位置）
├── sessions/                   # 每个会话一个 .jsonl + .meta.json（含 cwd / profileId / model）
│   └── <id>.subagents.jsonl    # 会话的子任务过程记录（轨迹导出用；删除会话时清理）
├── logs/app-YYYY-MM-DD.jsonl   # 按天轮转，保留 7 天
├── projects/<guid>/            # 没指定目录的项目，首次运行时自动开在这里
├── attachments/<sessionId>/    # 会话附件暂存；删除会话时一并清理
├── plugins/<id>/               # 插件目录，一个插件一个文件夹
├── plugins.json                # 插件的启用状态
├── projects.json               # 项目记录（目录 → 项目，会话按 projectId 归组）
├── trust.json                  # 项目审批模式（canonical cwd → manual / auto / full；缺省 full）
├── allowlist.json              # 「允许并记住」白名单（按项目目录分组；不放工作目录，模型写不进去）
├── mcp.json                    # 用户级 MCP server 配置
├── mcp-tokens.json             # MCP OAuth token（safeStorage 加密）
├── prompts/                    # 提示模板（*.md → 斜杠命令）
├── MEMORY.md                   # 全局记忆（模型通过 memory 工具维护）
├── USER.md                     # 用户画像（memory scope=user 维护，全量注入）
├── SOUL.md                     # 人格文件（存在即注入；设置里可编辑）
├── skills/<id>/SKILL.md        # 技能（模型通过 skills 工具自建自改）
├── memory-graph.json           # 记忆图谱（条目关联边）
├── memory-holo.json            # 记忆全息出处（来源会话 / 目录 / 时间）
```

> 数据目录固定为 `~/.metis`（可用 `METIS_HOME` 覆盖）。不做旧目录的自动迁移：
> 需要保留历史会话时，手工把 `sessions/` 等目录拷进 `~/.metis` 即可。

## 8. 交互约定

| 操作 | 效果 |
| --- | --- |
| `Enter` | 发送 |
| `Shift+Enter` | 换行 |
| 运行中 `Enter` | 追加到队列（下一步注入，不打断当前步骤） |
| 运行中 `Alt+Enter` | 排队跟进：本条任务结束后再提交（`Alt+↑` 随时取回编辑器） |
| `Esc` | 中止**当前会话**的任务（后台会话不受影响；完整中止全部会话用 `Ctrl+C`） |
| `Ctrl/Cmd+N` | 新建项目（选目录，项目立即落盘；会话仍为草稿制） |
| `Ctrl/Cmd+Shift+N` | 在当前项目下新建会话 |
| `Ctrl/Cmd+,` | 设置 |
| 侧栏品牌行右侧按钮 | 收起左侧边栏（状态记忆在 localStorage）；收起后顶栏左端出现「显示侧栏」，完整视图下该入口在面板标签栏右侧 |
| 输入区回形针 / 粘贴 / 拖入 | 添加附件（图片或文本文件，一条消息最多 8 个；模型不支持图片输入时图片会被拦下并说明原因） |
| 输入区 `@` | 引用工作目录里的文件：输入 `@` 加文件名片段弹出补全（↑↓ 选择、Enter/Tab 插入）；发送时自动把引用的文本文件内联为附件（≤256KB，草稿会话/读不到的按普通文字） |
| 顶栏 `提供商 · 模型` | 切换当前会话的提供商与模型（可手填模型名） |
| 顶栏 `思考 · 高` | 切换当前会话的思考强度（低/高/极致），可恢复跟随默认 |
| 会话卡片右键 | 重命名任务 / 克隆为独立会话 / 从资源管理器中打开 / 导出轨迹（Markdown / JSON）/ 置顶任务 / 删除会话；项目行右键：新建会话 / 重命名 / 打开目录 / 删除空项目 |
| 顶栏 `面板` | 展开会话区右侧功能面板，动作都在面板内完成：**打开浏览器** = 面板内嵌浏览器（`<webview>`，带地址栏 / 前进后退 / 刷新 / 首页，切走再切回不丢页面；
**链接点击开新选项卡**——target=_blank 与 window.open 会新建一个独立浏览器标签（各自 webview 与地址栏，
标签芯片显示站点名），非 http(s) 一律拒绝）；**查看工作空间** = 面板内目录树（懒加载逐层展开、显示文件大小，点文件预览——markdown 渲染、**HTML 在应用内真实渲染**（主进程起仅绑定 127.0.0.1 的静态服务器，webview 加载，相对路径的 CSS/JS/图片可解析，带随机 token 防本机其它进程扫读，路径经 `resolveInside` 校验；可切「源码」页签、可刷新）、其它类型看对 HEAD 的 diff 或用系统程序打开）；**查看变更** = git 变更列表与差异；**查看轨迹** = 按回合检查运行轨迹（工具参数 / 结果 / 耗时 / 成败逐层展开，带刷新）；**打开终端** = 面板内嵌终端（会话级持久 shell，保留 cd 状态与历史；**点击终端区域直接输入**——
输出末尾行内块状光标 + 闪烁动画，↑↓ 回溯输入历史，Ctrl+C 清行，支持 IME 与粘贴；**5 套配色主题**（浅色默认 / 纯黑 / 深蓝 / Solarized / 深色）与三档字号，圆角终端卡片，偏好记忆；全屏交互程序不支持；
终端全链路 UTF-8（严格解码失败自动回退 GBK、解不出的字符丢弃），工具栏可切换 PowerShell 7 / 5.1 / cmd / bash，「自动」= 系统默认，
Windows 上优先探测 PowerShell 7（含 Microsoft Store 版，位于 WindowsApps 执行别名），启动带版本横幅，
父进程的 PSModulePath 不会传入 shell（防模块解析错乱）），另有会话产物列表（write/edit 产出过的文件，点击用系统程序打开）。面板**按会话归属**：每个会话各自记住展开 / 收起、已开的标签页与工作空间里选中的文件（预览内容随会话保留，切回来不用重新点），面板宽度仍是全局偏好 |
| 工具卡片「在面板中预览」 | `write` / `edit` 写出 `.md` / `.html` / 图片时出现在卡片底部：点击展开面板、在文件树里定位并预览；设置 → 运行 的「产物预览」可改为自动展开或不提示。自动展开只响应模型显式标记 `present=true` 的产物（工具说明里要求它只在「页面 / 报告 / 图表」这类给人看的成果上设），避免每写一个文件就抢焦点 |
| 助手消息「分叉」 | 以该消息为父节点开新分支 |
| 助手消息 `‹ 1/3 ›` | 在兄弟分支间切换 |
| 失败回复「重试这一步」 | 仅当最后一条是失败回复时出现：把 leaf 回退一格重新请求**同一份上下文**，不新增 user 消息；失败的那次留成兄弟分支，可用 `‹ ›` 切回对照。终端版对应 `/retry` |

## 9. 稳定性设计

- **路径守卫**：`resolveInside()` 以**当前会话的目录**为根，对每个文件操作做 `relative` 校验，`../` 与绝对路径越界一律拒绝；
  对目标或最近存在的父目录做 `realpath` 解析，新建文件也不能通过符号链接或 junction 写到目录外；解析用 `realpathSync.native`，
  Windows 的 8.3 短名（`ENV~1`）会先还原成真实文件名再做敏感文件判定；
  悬空链接和无法验证真实路径的目标拒绝访问；
  工作空间面板的变更差异与产物打开同样只允许目录内的相对路径（并做真实路径校验）。
- **bash 不在路径守卫之内**：`bash` 在工作目录里起进程，但命令本身可以 `cd` 或用绝对路径读到目录外的东西
  ——这是"能跑构建 / 测试 / git"的前提，不是遗漏。越界拦截只对 `read` / `write` / `edit` 与面板操作生效；
  bash 侧只做凭据过滤（见下一条）。要限制代理的活动范围，就把项目指向只读或隔离的仓库。
- **命令前置筛查**（判定与强制分离，对齐 Codex execpolicy）：执行前做保守拆解
  （含重定向/命令替换/换行的整条视为不可拆，**逐个后缀扫描**）+ 包装器解包（env / nice / time / xargs /
  timeout / watch / flock / setsid / busybox… 连同它们的值选项与位置参数；`sudo` / `doas` 是终点，不越过）
  + 命令名归一（取路径末段、去掉 `.exe` / `.cmd`、`python3.12` 归到 `python`）+ 危险启发式
  （`rm -rf` / `git push --force` 与 `+refspec` / `git reset --hard` / `git checkout -- .` / `git restore` /
  `git stash drop` / `git branch -D` / `git clean -f` / 格式化 / `reg add|delete|import` / 关机重启 /
  `Remove-Item -Recurse` / `find -delete` / `管道进解释器` / `bash -o pipefail -c` · `cmd /c` ·
  `powershell -ExecutionPolicy Bypass -Command` · `wsl` · `npx -c` · `eval` · `iex` 等内联执行入口）——
  命中即弹 ask 卡片由你放行。分词器同时按 **POSIX / PowerShell / cmd 三种引号约定**各解析一遍并取并集：
  转义引号、单引号、反斜杠不会把分隔符藏起来。超过 2000 字符的危险命令直接拒绝（卡片无法完整展示，
  不给一键批准）。「允许并记住」把**触发危险的那条命令的真实命令头**记进 `~/.metis/allowlist.json`
  （按项目目录分组，不放在模型写得进去的工作目录里；解释器 / 提权 / 删除原语 / 包装器 / `iex` / `wsl` /
  `npx` 等红线永不入列）。审批答案按选项下标判定，自由输入里的否定词（如「不允许」）不会被当成允许。
  提权只在命令位置判定（`grep sudo` 不算）。判定层被打穿最多多一次确认，不是一次事故。
- **敏感文件 deny-read**：`read` / `edit` / `write` 默认拒绝 `.env*` / `*.pem` / `id_rsa*` / `*credential*`
  类文件——edit 的 diff 回显与 write 的静默覆盖和 read 同一策略（deny-read 是唯一不能通过升级获得的东西）；
  设置 → 运行 可调。
- **凭据隔离**：bash 子进程**与 MCP stdio 子进程**的环境变量都会剔除名字带 KEY / TOKEN / SECRET /
  PASSWORD / CREDENTIAL 的条目，避免模型用 `env` 之类命令直接读走 API Key。
- **fetch 只面向公网**：DNS 解析后拒绝私网 / 回环 / 链路本地 / 云 metadata（169.254.169.254），
  DNS 失败按拒绝处理（fail-closed）；重定向手动跟随、每一跳复检。
- **提示注入边界**：AGENTS.md、全局记忆与插件说明注入 system prompt 时会声明它们是"本地数据"，
  与 `Rules` 冲突时以 `Rules` 为准。
- **中断一致性**：任何中断都会为已发出的 `tool_use` 补一条 `tool_result`，避免会话结构损坏导致后续请求 400。
- **重试策略**（对齐 Codex / Claude Code）：连接阶段失败退避 **0.5 / 1 / 2 / 4 / 8 秒**（±20% 抖动，
  总预算 25s）；限流与 5xx 起步更缓并**尊重 `Retry-After`**（秒数与 HTTP 日期都认，封顶 60s，保底 500ms，
  总预算 60s）；**已经推过 token 就不再重试**（否则出现重复文本/重影思考），401/403/400 与 TLS 证书错误
  立刻失败，408 视为可重试的服务端错误；SSE body 中段的 socket 断开也走统一分类与重试
  （裸 `TypeError: terminated` 不再不可读）。兼容网关不认识的参数按**报错字段名**精确剔除重试。
  每次重试都发一条「连接失败，1.0 秒后重试（1/5）」——静默重试和卡死在观感上没有区别。
- **网络错误可诊断**：undici 只抛 `TypeError: fetch failed`，真正原因挂在 `cause` 上
  （Node 20+ 的 autoSelectFamily 还会把多地址失败包成 `AggregateError.errors`）。这里把整条 cause 链摊平，
  按 DNS / 端口拒绝 / 超时 / 连接重置 / 证书 / 保留端口分类，消息里带 host、系统错误码与耗时：
  `连接 127.0.0.1:59321 被拒绝：base URL 端口不对，或本地代理 / 网关没在监听（ECONNREFUSED，0.0s）`。
  注意 Node 的错误码是 `ETIMEDOUT`（E-TIME-DOUT），不含 `TIMEOUT` 子串，只写 `TIMEOUT` 会漏判。
- **超时与清理**：bash 默认 120s 超时，超时/中断时在 Windows 上用 `taskkill /T /F` 杀进程树。
- **输出限额**：命令输出 200KB、文件读取默认 2000 行（单次最大 5000 行）、diff 200 行，超出即截断并明确告知模型与用户；
  模型侧输出上限默认**自动跟随模型**：接口给了 `max_output_tokens` 就用它，没有查内置表，再没有兜底 16384。
- **流式看门狗**：SSE 每收到一块数据就重置 120s 空闲计时；连接不断但没数据时主动中断并提示「等待模型响应超时」，不会无限转圈。
- **推理模型**：`reasoning_content`（OpenAI 兼容）与 `thinking_delta`（Anthropic）只用于界面「思考中」提示，**不写入历史**，既不会污染后续请求，也不会撑爆上下文。
- **思考强度**：顶栏「思考」chip 可随时切 `低/高/极致`（只写当前会话 meta，可一键恢复跟随默认）；
  设置 → 运行 里是**新会话的默认值**。OpenAI 兼容协议发 `reasoning_effort`，Anthropic 发 `output_config.effort`；
  若思考把输出额度吃光（`finish_reason=length` 且只有思维链），会**自动降到 `low` 重试一次**并提示，
  而不是直接把错误丢给用户；
  仅当模型名白名单命中（GLM-4.5+ / o 系列 / GPT-5+ / DeepSeek-R1 / Claude 5.x）才带该字段，
  服务端若仍明确报「参数不认识」（unsupported parameter / unknown field 等），OpenAI 兼容协议最多
  剔除 `reasoning_effort`、`tool_choice` 各重试一次，Anthropic 剔除 `output_config` 重试一次——
  绝不因为一个可选参数把请求打死；其它 400（真实参数错误）原样透传，不盲目删参数。
- **原子写与跨进程文件锁**：所有 JSON 落盘走 `tmp + fsync + rename`（临时名带 pid，桌面端与 CLI
  共用数据目录时不会互相覆盖临时文件）；会话 meta / JSONL 追加、记忆与项目记录的读改写都包在
  **mkdir 文件锁**里（跨进程互斥、`Atomics.wait` 自旋等待、过期锁回收带双重确认）。
  JSONL 条目带**单调序号 `ord`**（旧格式行读取按行号补齐——fork 按引用、增量恢复的地基），
  追加前**自愈半行**（崩溃留下的无换行尾行不会吞掉新条目）；meta 写失败 `truncate` 回滚，
  损坏的记忆图谱 / 项目文件**拒绝用默认值覆盖**，宁可报错也不静默清空。
- **IPC 与 Webview 加固**：所有 IPC handler 只接受主窗口的主 frame（校验 dev origin / `file://` 协议），
  远程 iframe 拿不到特权 API；`will-attach-webview` 强制去 preload、关 nodeIntegration、开沙箱、只放行 http(s)；
  设备 / 隐私权限默认全拒。可变 IPC 通道按 **serialization scope** 串行
  （会话级：chat/分支/重试/压缩；全局级：配置/项目/MCP——对齐 Codex app-server 的声明式并发）。
- **发送协议契约**（对齐 Codex StartOrSteer）：发送返回 `started / steered / followUpQueued / declined`
  四型——**declined 既不落盘也不入队**；`expectedRunId` 乐观并发（run 已换代时拒绝，不注入调用方
  没见过的上下文），`clientId` 幂等（重发不产生重复消息）。
- **截断的工具调用不执行**：输出因长度截断（`finish_reason=length`）时，未写完的 tool_use 参数一律不执行，
  而是为每个调用补一条可重发的错误结果，模型下一步自行重发——半截参数被执行比报错危险得多。
- **OAuth 竞态**：回调先验 `state` 再处理 error / code（跨站伪造的 error 不能中止有效登录）；
  token 刷新 single-flight（并发过期只发一次请求），刷新途中 logout / 重新登录不会把旧响应写回凭据。
- **bash 长任务**：每 800ms 上报一行进度（`tool_update` 事件，剥 ANSI 与 PowerShell CLIXML 包装，只进 UI 不落盘）；
  完整输出超 200KB 时自动落盘临时文件（上限 5MB）并在结果里给出路径，模型按需读取。
- **附件边界**：附件只收图片（png/jpeg/webp/gif，≤10MB）与文本文件（≤256KB），暂存在数据目录里；
  请求构造时校验路径必须位于本会话的附件目录内，元数据随消息进 JSONL，分支回放同样有效；
  文本附件在请求里内联为带标记的正文，图片按 OpenAI（data URL）/ Anthropic（base64 块）协议分别构造。
- **渲染层隔离**：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，能力全部经 preload 白名单暴露。
- **单实例**：重复启动只会聚焦已有窗口。
- **托盘常驻**：关闭窗口 = 最小化到托盘（窗口状态照常保存，后台任务继续跑）；托盘左键切换显隐，
  右键菜单「打开 Metis / 退出」，真正退出只从托盘或退出菜单走；窗口藏在托盘时任务结束弹气泡提醒。
  托盘图标为小尺寸专用绘制（深色圆角方块 + 粗笔画 π，SDF 逐像素渲染 + 内存多尺寸 ICO），
  不依赖大图缩放，小尺寸边缘锐利。
- **终端版**（`npm run metis`；需先 `npm run build` 生成 `out/main/cli.js`）：纯 Node REPL，零 Electron 依赖，与桌面版共用
  runner / 会话 / 工具 / 插件 / MCP / 记忆 / 轨迹 / 子智能体全部核心。流式渲染（增量按 16ms 合批写入、
  工具行 `⏺ name 参数` → `✓ 结果 · 耗时`、用量行与成本估算）。运行中输入与桌面端同语义：
  **Enter = 插话**（下一步开始前注入，不打断当前步骤）、**Alt+Enter = 排队跟进**（本条任务正常结束后提交，
  `/queue` 管理）；`!cmd` 执行命令并把输出交给模型、`!!cmd` 只执行不进上下文。
  **Ctrl+C 中止全部会话的任务**（`!cmd` 也吃得中止），**Esc 只中止当前会话**（后台会话继续跑，并提示如何全部中止）；
  管道被下游关闭（EPIPE）、收到 SIGINT/SIGTERM 时同样会中止任务
并收尾 MCP 连接与日志，不会留下孤儿进程。输入 `/` 弹出**命令面板**（↑↓ 选择、Tab 补全、分页）。
  命令：`/help /new /sessions /switch /login /logout /thinking /compact /retry /queue /attach /export /copy
  /session /branch /clone /label /labels /memory /tools /prompts /trust /reload /quit`；
  `/model` 已并入 `/login model`；`~/.metis/prompts/*.md` 与项目 `.metis/prompts/*.md` 自动变成斜杠命令。
  启动默认值对齐主流 CLI（Claude Code / Codex / pi / ZCode）：**无参数 = 在当前目录新建会话**；
  `-c` / `--continue` 恢复当前目录最近一条，`-r` / `--resume [编号|id]` 打开会话选择器
  （默认只看当前目录，加 `--all` 放开）。会话创建时记录工作目录且此后不变，工具、`@路径` 与项目资源都从该目录解析。
  其它参数：`--new`（强制新会话）、`--session <id>`（跨目录恢复）、`--dir <目录>`（本次目录，同时是 -c/-r 的筛选范围）、
  `--home <数据目录>`、
  `--print <任务>`（无头单跑，非 TTY 可从 stdin 读任务）、`--json`（JSONL 事件流）、
  `--rpc`（常驻 JSONL RPC：prompt / steer / follow_up / abort / queue / take_queue / shutdown）、
  `--help`、`--version`（后两条不加载内核，只读命令表）。
  装成全局命令：`npm link` 后直接 `metis`（需 Node ≥ 20；`bin` 已声明，入口带 shebang，
  Windows 的 `.cmd` shim 与 macOS/Linux 的符号链接都能跑）。要免 Node 的单文件 exe 见 §6 的 `dist:cli`。

## 10. 验证

`npm run smoke` 会拉起一个本地假模型服务，完整跑一遍：

1. 流式文本 + 分片 `tool_calls` 解析；
2. 四个工具真实执行（写文件 → 读文件 → 编辑 → 执行命令）并校验落盘结果；
3. 消息结构与 token 用量；
4. 路径越界拒绝、缺失文件错误可读；
5. 会话树分叉与分支切换；
6. 配置不回传明文 Key、缺 Key 时报错明确；
7. 提供商地址识别（kimi / kimi-coding / zai / zai-coding / deepseek，含同域不同路径）；
8. `/models` 读取、排序、字段保留，以及 404 时的可读提示；
9. v1 → v2 配置迁移（Key 与模型选择不丢）；
10. 会话级模型与会话级目录：两个会话并行各用各的模型、文件各自落在自己的目录；
11. 惰性目录：不选目录新建 → 首轮自动在 `projects/<guid>` 建目录，工具落在里面；开始前可改目录、开始后被锁定；
12. 插件：识别清单、工具进入规格表、提示词注入、工具可执行、停用后下线；
13. 流式鲁棒性：只返回思维链时报错可读、卡住的流会主动超时；
14. 思考强度：推理模型带上 `reasoning_effort`，服务端不认时自动降级重试；会话级覆盖可写入/恢复；
15. 输出上限：请求带 `max_tokens`，思考吃光额度时自动降档重试并拿到正文；
16. 模型参数：解析接口返回的 `context_length` / `max_completion_tokens` / `input_modalities`，缺失时用内置表兜底；
17. 破损工具参数拒绝执行、响应头等待有超时；
18. 附件：图片/文本按类型暂存、文本内联进请求、删除会话时清理附件目录；
19. 运行轨迹：按用户消息分段、收集工具往返与耗时、token 按回合聚合、Markdown 报告结构完整；
20. 子智能体：task 派生 → 子循环真实执行工具 → 汇报作为结果写回、过程写入独立子过程文件（主历史不混入、8KB 截断）、统计进 meta 与轨迹；
21. 子智能体进阶：同轮多 task 并行（两个 tool_start 先于首个 tool_end）、进度事件不混入主历史；
22. 子类型与子过程：explore 无写类工具、子过程落盘并被轨迹 JSON 关联、删除会话时清理；
23. 记忆：append 写入带日期、新会话 system 注入记忆、rewrite 全量覆盖、删会话不误删记忆；
24. MemoryGraph 与全息：append 自动分配 id、link 建边、related 打分召回 + 图扩展、全息记录会话来源、rewrite 清理失效边；
25. RepoMind：deps 正向 / usedby 反向 / symbol 定位 / rebuild 重建；
26. 终端版：子进程跑 CLI 完成真实对话（工具执行 → 结果渲染 → 用量行 → 会话落盘）；
27. GitHub 安装链路：zip 解包（条目数/解压大小上限）、URL 解析（根 / 分支 / 子目录 / 非 GitHub 拒绝）、目录安装落盘；
28. 日志落盘且包含 `run.start` / `run.end` / 工具记录；
29. OpenAI OAuth：PKCE（challenge 可复算）、JWT 解码、假认证服务跑完整登录流（授权 URL 参数、
    code_verifier 匹配、state 篡改拒绝、token 落库不外泄、refresh 轮换、过期自动刷新）；
30. Responses 协议：请求映射（instructions / reasoning.effort / max_output_tokens / input_text）、
    SSE 事件流（文本 / 思考 / 工具调用分片拼装 / 用量 / 停机原因）；
31. 上下文压缩：当前分支 → 模型摘要 → 摘要成为新分支根（原分支完整保留、可切回）、压缩后可继续对话、
    压缩期间发送进入排队（不并发起抢 leaf 的 run）、压缩中拒绝重复压缩、中止后原分支不变且排队消息已落盘；
32. 闭环学习：记忆分词检索（拉丁 + CJK 2-gram、相关条目排最前）、超限检索式注入（相关 + 最新、长度受控）、
    nudge 触发与消除、技能 write/list/read、fetch 的 HTML 正文提取与非 http 拒绝、
    USER.md / SOUL.md / 技能索引注入 system prompt；
33. 空转提醒与预算提醒（都只提醒，不中止）：
    参数/结果指纹（键序无关、bash footer 耗时被抹掉、isError 参与）、
    同参数同结果 3 次不动作 / 4 次提醒 / 5–7 次不刷屏 / 8 次再提醒、同参数但结果变化不提醒、
    连续失败 2 次不动作 / 3 次提醒 / 4 次不刷屏、A→B→A→B 4 步不动作 / 6 步提醒、A==B 不误报交替；
    预算提醒窗口未知不判断、剩余 80% 不提醒、50%/25%/10% 三档各提醒一次且不重复不回退、
    端到端跑 10 次相同调用（第 4/8 次各提醒一次、跑完模型自己收尾、`run_end.status` 始终为 `done`）、
    端到端预算（窗口设 1000、usage 递增，第 3/4/5 次各触发一档、用户侧三条 info、运行不中止）；
34. ZCode 借鉴：插件 beforeTool 钩子（deny/modify/放行 + executeTool 全链路）、ask 桥（投递/回填/结果）、
    cron（解析/匹配/OR 语义/非法拒绝）、跨会话检索（命中与空查询）、chart（解析/拒绝坏数据/几何/折线 path）。
35. 网络错误与退避重试：`fetch failed` 的 cause 链摊平（普通 cause / AggregateError 多地址 / 证书 / 保留端口）、
    分类与可重试性判定、`Retry-After` 秒数与 HTTP 日期两种写法、假服务端前两次掐断连接后自动重试到成功
    （用户侧收到 1/5、2/5 两次提示、不留下 error 消息）、重试用尽后立即返回而不是无限转圈。
36. 重试上一步：最后一条不是失败回复时拒绝、失败回复回退一格重新生成、**不新增 user 消息**、
    失败的那次仍在会话树里且与新回复成为兄弟（可切回）；渲染层回归覆盖按钮出现与 `chat:retry` 派发。
37. 项目归组与多会话：旧会话按 cwd 归入项目、同目录唯一项目、多会话共享 projectId、重命名 / 折叠 / 删除。
38. CLI 斜杠命令：Tab 补全与命令菜单（分页、行内说明、无匹配为空）；提示模板
    （frontmatter、`${1:-默认}` 参数展开、项目 scope 覆盖同名）。
39. 压缩管线与自动压缩：`serializeConversation` / `extractFileOperations` / `fileOperationsSection` 单测；
    端到端用接近窗口上限的 usage 触发摘要新分支、保留近期消息与最终回答；`autoCompact=false` 不触发。
40. 项目审批模式：资源检测（含项目 MCP）、v1 迁移（true → manual、false → 默认 full）、
    默认 full、设置/清除、AGENTS.md 加载门控；[51] 审批判定表驱动（manual / auto / full × 红线 / opaque / allowlist）。
41. 分支摘要与标签：`switchBranchWithSummary` 生成「分支摘要」消息、follow-up 队列语义、
    会话克隆（含标签与来源）、标签持久化。
42. MCP：stdio 工具（initialize / tools 列表 / tools/call、`mcp__server__tool` 命名空间、坏配置报 error）、
    streamable HTTP（resources / prompts / OAuth）、旧版 HTTP+SSE 传输、elicitation 表单桥
    （schema 解析 enum / required、统一回填、decline 拒绝、结束后不可重复回填）。
45. MCP 失败路径与非阻塞授权（smoke `[45]`）：stdio ENOENT 记为错误、401 建立授权会话后 reload 立即返回
    （status 带 authUrl）、closeAll 取消授权、并发 reload 串行化、run_end 统一取消未决表单、
    schema 推断 elicitation 值类型。
46. 协议契约（`[46]`）：`started / steered / followUpQueued / declined` 全类型、同 `clientId` 重放不产生重复消息、
    `expectedRunId` 不匹配 declined 且不落盘不入队。
47. 存储进化（`[47]`）：JSONL 条目带单调 `ord`、旧格式行读取补齐、半行自愈、子任务过程文件同锁追加。
48. 命令筛查与敏感文件（`[48]`）：保守拆解 / 危险启发式（rm -rf、sudo 解包、管道进解释器）/ 重定向不可拆、
    allowlist 拒绝红线 token、fetch 拒绝回环与 DNS 失败 fail-closed、read 敏感文件默认拒绝与 allow 放行。
49. 技能管理（`[49]`）：管理器创建的技能与 agent 工具的 `loadSkills` 格式互通、更新覆盖正文与描述、
    路径穿越 / 大写等非法 id 拒绝且目录外无写入、删除后读取报错可读。
50. 定时任务工具（`[50]`）：对话创建（绑定当前会话）、list 只见本会话、update 改 cron 与启停、
    非法 cron 拒绝、跨会话 update/delete 拒绝、落盘与设置页同源、删除后列表为空。
52. HTML 预览服务器（`[52]`）：仅绑定 127.0.0.1、HTML 按页面类型返回、相对子路径资源可解析、
    目录请求落到 index.html、`%2e%2e` 编码越界拒绝、错误 token / 未知会话 / 缺失文件 404；
    隐藏文件、凭据类文件与 `.git` 等工具目录 404（被预览页面能读到 URL 里的 token，这类路径不对它开放）。
53. 错误收尾（`[53]`）：运行中出错时遗留的 steering 消息落盘保留而不是被新 run 反复重放（不产生第二个 run_end），
    用户侧收到"本轮出错了"提示；正常收尾的竞态残留仍交给下一个 run。
54. MCP sampling 归属（`[54]`）：按发起连接的会话选择绑定的模型、把通知投递到该会话，
    并复用该会话的 abort signal（用户按 Esc 可中断）；无归属时退回全局默认。
55. 跨进程缓存（`[55]`）：另一个 SessionStore 实例以原子写等长改写 meta 并把 mtime 拨回原值后，
    本实例仍能依 inode 变化读到最新内容。
56. 安全回归（`[56]`）：重定向后藏的命令、bash 转义引号、cmd 撇号、`bash -c` / `cmd /c` 内联执行都会触发询问，
    带参数的解释器脚本不误判；白名单落在数据目录并按项目隔离、「记住」记的是危险段的 token；
    自由输入「不允许」按拒绝处理；edit / write 与 read 同一敏感文件策略；
    项目级资源首次确认的拒绝 / 无提问通道 / 确认 / 已确认四种路径（AGENTS.md 注入与否、模式是否保存、确认事件）。
57. 子智能体截断保护（`[57]`）：子任务的工具调用被长度上限截断时不执行，补可重发的错误结果并继续。
58. 配置写路径（`[58]`）：两个实例共用 config.json，后写者（窗口状态 / 目录记忆）不覆盖先写者的模型与会话指针。
59. 命令筛查规则表（`[59]`）：包装器（xargs / timeout / nice / env / flock / su…）解包后的真实命令头被记录；
    值选项后的内联开关（`bash -o pipefail -c`、`powershell -ExecutionPolicy Bypass -Command`）、带扩展名 /
    全路径 / 版本号的解释器（`cmd.exe /c`、`/bin/bash -c`、`python3.12 -c`）、`wsl` / `npx -c` / `eval` / `iex`
    在手动与自动审批下都询问；`git checkout -- .` / `restore` / `stash drop` / `branch -D` / `push +refspec` /
    `clean --force` 等在手动审批下询问；常见开发命令不误报；包装器与内联入口永不入白名单。
60. 路径别名（`[60]`）：Windows 8.3 短名（`ENV~1`）读 `.env` 被拒绝（本机未启用短名时跳过）；预览对 `%5C`
    藏起来的嵌套 `.git`、`.npmrc` 与指向 `.git` 的目录链接一律 404。
61. 审批卡片与确认指纹（`[61]`）：超过 2000 字符的危险命令直接拒绝而不弹截断的卡片，未超长的完整可见；
    保存 MCP token 只替换自己的条目；`.metis/mcp.json` 变化后重新询问，确认后恢复加载。
62. 渲染层（ui-e2e / Electron 冒烟）：慢命令执行期间显示工具名与「执行中」气泡，结束后实时行消失；
    提问卡片弹出即聚焦首个选项，收起「其他」输入框后焦点回到按钮，Esc 按「没有回答」回填而不是中止任务。
63. 产物预览（`[62]` + ui-e2e）：`write` 写出 `.md` 时内核发一条 `artifact_ready`（`.txt` 不发），
    只有显式 `present=true` 的产物带展示标记；工具卡片出现「在面板中预览」，
    点击后面板打开文件视图并选中该文件、markdown 正常渲染。

边界与并发回归（smoke 输出 `[34]`，拆在 `scripts/boundary-regressions.ts` / `system-regressions.ts` /
`agent-regressions.ts`）：路径守卫的新文件 / 多级父目录 / 悬空链接越界、并发提问各自关闭一次、
中止后排队消息只保存一次、子类型工具白名单、并行子任务 ask 不串线、失败定时任务不重试等；
各分节内还散布回归检查：`tool_update` 进度事件、bash `structured` 结构化结果、maxTokens 截断的工具
不真正执行、附件发送失败回滚、换 origin 清 Key / 同 origin 保留、OAuth state 顺序与并发刷新单飞、
插件 afterTool（deny 不触发）、损坏记忆图拒绝覆盖、CLI `--print` / `--json` / `--rpc` 无头与 RPC。

另有 `npm run smoke:electron` 用真实 Electron 验证：窗口创建、渲染层沙箱配置、preload 桥接、
基础 IPC（bootstrap / 建会话 / 列表），以及注入夹具会话后的 **UI 断言**——侧栏右键菜单
（重命名 / 资源管理器 / 置顶 / 删除四项齐全）与 Markdown 渲染结构（标题 / 列表含嵌套缩进 /
引用 / 表格 / 代码块 / 分隔线 / 粗斜删 / 链接 / snake_case 完好）。

`npm run smoke:ui` 再进一步：**不桩任何东西**——起真主进程 + 假模型服务（临时 `METIS_HOME` 与独立
Chromium `userData`，不碰真实会话与真实界面偏好），用真实 DOM 点击走完整链路：起始页新建项目 →
项目出现在侧栏、草稿会话不写侧栏 → 侧栏收起 / 恢复（含完整视图下的恢复入口）→
发送 → 流式文本 → 工具卡片 → JSONL 落盘、会话嵌套进项目并记录 projectId →
运行中追加消息进排队并被注入 → 失败块 →「重试这一步」→ 上下文压缩切摘要分支 →
项目下再开一条会话（两条共用同一项目）→ 文件视图目录树与预览并排。
三层分工：`smoke` 证逻辑、`smoke:electron` 证挂载与 IPC、`smoke:ui` 证「人点下去真的能用」。

## 11. 已知限制

- 桌面版与终端版**可以共用同一个数据目录**了：会话 meta / JSONL 追加 / 记忆 / 项目记录的读改写
  都有跨进程文件锁与原子写兜底。但**运行时状态不跨进程同步**（同一会话两端的内存缓存互不可见），
  仍不建议两端同时对同一个会话发消息。
- 一个项目绑定一个目录；需要同时处理两套代码就建两个项目。
- 插件在主进程内运行，没有沙箱与权限提示；只装可信来源。
- MCP server 同样在本机运行（stdio 是子进程、HTTP 可访问网络）；项目级 `.metis/mcp.json` 有审批模式门控，
  用户级 `mcp.json` 由你自己保管——同样只配信任来源。
- 从 GitHub 安装只支持公开仓库（没有配 token 的地方），私有仓库请先下载到本地再装。
- **不设步数上限**：一轮任务跑多少步由模型自己决定，循环的终止条件只有「模型不再调用工具」和用户 `Esc`。
  步数与任务难度无关（改一处代码 3 步、大重构 60 步都正常），拿它当闸门只会误杀长任务。
  这也是 Codex / Claude Code 的做法：Codex CLI 与 Claude Code CLI 都没有轮次上限（Claude 的 Agent SDK 才有 opt-in `maxTurns`）。
  真正会杀死任务的是上下文窗口，由状态栏的占用比例 + 手动压缩兜底。
- **防失控靠两条协作式信号，不靠拦截**：真正的硬约束是上下文窗口，所以把「还剩多少」直接告诉模型，由它自己收尾。

  **1) 上下文预算提醒**（对齐 Codex 的 `RolloutBudget`）：

  ```rust
  // codex-rs/core/src/rollout_budget.rs
  let reminder_index = config.reminder_at_remaining_tokens
      .iter().filter(|&&t| remaining_tokens <= t).count();  // 每个阈值只提醒一次
  ```

  本项目在剩余 50% / 25% / 10% 各提醒一次（≈ 已用 50% / 75% / 90%，与状态栏阈值对齐），
  `delivered` 计数器保证同一档不重复、也不会回退。提醒追加在 tool 结果末尾，
  措辞分两档：半程只说「收着做」，最后一档明确要求「优先收尾」。

  **2) 空转提醒**（stuck guard，**只提醒，绝不中止**）：

  判据不是步数，而是「这一步有没有产生新信息」，维度取自 OpenHands SDK 与 Cline：

  | 模式 | 阈值 | 来源 |
  | --- | --- | --- |
  | 同参数 + 同结果 | 4（到阈值后每 4 次再提） | OpenHands `action_observation=4` |
  | 连续失败（不看参数是否相同） | 3（每 3 次再提） | OpenHands `action_error=3` / Cline `maxConsecutiveMistakes` |
  | A→B→A→B 交替 | 6（每 6 次再提） | OpenHands `alternating_pattern=6` |

  实现细节：参数指纹按键名递归排序（`{path, limit}` 与 `{limit, path}` 同一次）；
  结果指纹抹掉 bash footer 里的耗时（否则同命令同输出永远判成「结果不同」，永不触发）；
  **同参数但结果在变不算空转**（读正在被改的文件是有进展的）；A==B 归 identical 管、不报交替；
  用户注入 steering 时窗口清空（对齐 OpenHands 按最后一条 user 消息切窗口）；主循环与子智能体各持一份。

  > 为什么不做硬停：Codex 源码里没有行为级轮次/重复检测，Claude Code 的硬停只针对**它自己制造的**循环
  > （stop hook 连击 8 次、compact 反复 thrashing 后报错）。空转该由模型自己判断要不要换思路，
  > 用户随时可以 `Esc` 接管。
- **上下文占用的分母按「接口 → 内置表」取值**：模型窗口优先用服务商 `/models` 返回的 `context_length`，
  只有接口没给时才回落到内置兜底表；否则像 `deepseek-flash`（接口 1M、表里泛化的 128K）这种会被算成 161%，
  封顶显示成常年的假 100%。鼠标悬停在占比上可看到「输入 token / 窗口 token」的原始数值。
- **自动压缩是保守的**：仅在回合正常收尾、follow-up 队列为空、剩余窗口 ≤10% 时触发一次摘要新分支，
  一次 run 最多一次（设置 → 运行 可关）。手动压缩始终可用（状态栏 ≥60% 出现按钮、≥75% 变黄、≥90% 变红）；
  压缩 = 摘要新分支，**原历史一个字不动**（Metis 的取向：不偷偷改你的历史）；超限报错时不自动压缩，仍由你手动触发。
  压缩是一次完整的模型往返，期间会话处于「运行中」：此时发的消息**排队**，压缩结束后按顺序交给一个正常
  回合处理（不会和摘要新根抢 leaf）；按 `Esc` 可中止压缩，原分支保持不变，排队消息照常落盘；
  写摘要分支失败时会把 leaf 指回原分支，不会留下残缺上下文。
- 只保留两个协议族，其他厂商通过 OpenAI 兼容网关接入。
- **Node 的 fetch 不走系统代理**：桌面版与终端版都用内置 `fetch`（undici），它不读 `HTTPS_PROXY`
  （Node 24 才有 `NODE_USE_ENV_PROXY`）。所以 Clash / v2ray 的「系统代理」模式对它无效——
  要么开 **TUN / 增强模式**（网卡层接管），要么把 base URL 直接指向代理的端口。
  报错里出现 `ENOTFOUND` / `ETIMEDOUT` 时先查这一条。
- 模型列表依赖服务商提供 `GET /models`；部分网关禁用了该接口，此时只能手动输入模型名。
- 一个提供商档案绑定一套 baseUrl + Key；同一厂商的多账号可各建一个自定义档案。
- 未做代码高亮，diff 与代码块使用等宽字体呈现。
- **命令筛查是黑名单启发式，不是沙箱**：文件形式的解释器执行（`python x.py`、`sh a.sh`、`node x.js`）
  不触发询问——否则手动模式下每次跑测试都要确认；`find -delete`、PowerShell 的等价写法等也不在启发式内。
  手动审批的价值是「明显危险的动作会停下来」，不是把本机锁死。
- **预览服务器与被预览页面**：页面本身能从 URL 读到 token，因此项目内**非隐藏、非敏感**的文件对它可读；
  隐藏文件 / 凭据类文件 / `.git` 等工具目录不开放，且按解析后的真实路径判定——`%5C` 反斜杠、
  8.3 短名、项目内的目录链接都藏不住。预览来源不可信的 HTML 前先想清楚这一点。
- **模型没有 UI 控制权**：右侧功能面板的开关、页签、内嵌浏览器与终端都是渲染层的本地状态，
  `preload` / IPC 里没有对应通道，模型也没有「打开面板 / 切页签」这类工具——它只能读（`read` / `fetch` / `bash`）。
  唯一的接口是**语义事件**：`write` / `edit` 写出可预览文件（`.md` / `.html` / 图片）时，内核发一条
  `artifact_ready { path, kind, present }`，不携带任何界面指令；`present` 是模型显式声明的「这次产出值得看一眼」，
  渲染层按 `previewAutoOpen` 决定「不提示 / 卡片给入口 / 仅对 present 的产物自动展开」。
  这是有意的分层：内核不反向依赖 Electron。
- 图标只有静态 SVG 源，没有做 macOS 的 `.icns`（需要在 mac 上跑一次 `electron-builder` 才会生成）。
