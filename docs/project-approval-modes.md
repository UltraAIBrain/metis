# 项目级审批模式改造

## Context

输入框下方的「项目信任」chip 目前只有 信任 / 不信任 / 清除决定 三态，未决定时依赖设置 → 运行里的**全局**策略（ask / always / never）。这既不符合「每个项目不同」的操作直觉，也让全局设置与项目状态互相纠缠。

目标：把该 chip 改造成**按项目保存的审批模式**，删除全局「项目资源信任」设置，参考三档审批 UI：

| 模式 | 危险命令 | 红线 / opaque 命令 | 项目资源（AGENTS.md、.metis、项目 MCP） | 敏感文件 |
| --- | --- | --- | --- | --- |
| 手动审批 | 询问 | 询问 | 加载 | 按全局 sensitiveFiles |
| 自动审批 | 放行 | 询问 | 加载 | 按全局 sensitiveFiles |
| 完全访问 | 放行 | 放行 | 加载 | 按全局 sensitiveFiles |
| 未设置（unset） | 放行（按默认 full） | 放行（按默认 full） | 不加载 | 按全局 sensitiveFiles |

已确认的三条语义：

1. 自动审批走**规则**：非红线且可判定（`!scan.opaque`）的危险命令直接放行；红线或 opaque 仍弹 ask，不做模型审核。
2. 显式选择任一模式 = 信任该项目并加载项目级资源；unset 不加载，且**没有全局回退**。
3. `deny-read` 不随模式放开，继续由现有全局「敏感文件读取」控制。
4. **落地口径（2026-11-27 已确认）**：未保存过模式的目录默认按完全访问执行，
   与设计初期表格里的「unset → 询问」不同——取舍是首次使用零摩擦，README 已如实写明。
   含项目级资源却未确认过的项目仍会先弹确认卡，并强制走手动审批。

## 实施步骤

### 1. 共享类型（`src/shared/types.ts`、`src/shared/ipc.ts`）

- 删除 `ProjectTrustPolicy`，新增 `ProjectApprovalMode = 'manual' | 'auto' | 'full'`。
- 删除 `PublicConfig.projectTrust` 与 `ConfigPatch.projectTrust`。
- IPC 通道改名：`sessionTrust → projectApproval`、`sessionTrustState → projectApprovalState`、`projectTrustClear → projectApprovalClear`（值分别为 `project:approval` / `project:approval-state` / `project:approval-clear`）。

### 2. 项目级存储（`src/main/trust.ts` → `src/main/project-approval.ts`）

- 文件仍为 `~/.metis/trust.json`，升级到 `{ version: 2, modes: Record<canonicalCwd, ProjectApprovalMode> }`。
- 复用现有 `canonical()` 规则（`resolve` + Windows 小写）。
- **迁移**：读到 v1 `decisions` 时，`true → 'manual'`、`false` 丢弃（等价 unset）、非法值丢弃；损坏仍按空处理，不阻断启动。
- 导出：`getProjectApproval(dir)`、`setProjectApproval(dir, mode)`、`clearProjectApproval(dir)`、`isProjectApproved(dir)`（= mode 存在）、`hasProjectResources(dir)`。
- `hasProjectResources` 补上 `.metis/mcp.json`（会启动本地进程，必须在提示里计入）。
- 删除 `isProjectTrusted(dir, policy)` 及 policy 语义。
- 更新引用：`src/main/ipc.ts`、`src/main/agent/runner.ts`、`src/cli/index.ts`、`scripts/smoke.ts`。

### 3. 全局配置清理（`src/main/config.ts`）

- 删除 `projectTrust` 字段、默认值、load 校验、patch 分支与 `PublicConfig` 组装（约 67 / 157 / 247-250 / 307-308 / 521 行）。
- 旧 `config.json` 里的残留 key 无需迁移，下次保存自然消失。

### 4. IPC / preload（`src/main/ipc.ts`、`src/preload/index.ts`）

- `project:approval-state`：返回 `{ hasDir: false } | { hasDir: true, cwd, mode?: ProjectApprovalMode, approved: boolean, hasResources: boolean }`。
- `project:approval`（set）与 `project:approval-clear` 使用 **`globalScoped`**（写的是跨会话文件，且会 reload MCP），设置后立即：
  - `await mcpHost.reload(cwd, isProjectApproved(cwd), id)`（项目级 MCP 随模式加载/卸载）
- preload 暴露 `projectApprovalState / setProjectApproval / clearProjectApproval`。
- 首次 `chatSend` 前现有的 `mcpHost.reload` 改为 `isProjectApproved(cwd)`。

### 5. 运行时与工具（`runner.ts`、`tools/types.ts`、`command-guard.ts`、`bash.ts`）

- `runner`：
  - 每步循环开始时重读 `approved = isProjectApproved(cwd)` 与 `mode = getProjectApproval(cwd)`，`buildSystemPrompt(..., { projectTrusted: approved })`，使运行中切换对后续步骤生效。
  - `mcpHost.reload(cwd, approved, sessionId)` 用新布尔值。
  - unset 且有项目资源时的 notice 改为：「当前项目未设置审批模式，本次不加载 AGENTS.md 和项目资源；可在输入框下方选择「手动审批 / 自动审批 / 完全访问」。」
  - 两处 `executeTool` 的 ctx（子智能体与主循环）注入 `approvalMode: mode ?? 'manual'`。
- `ToolContext` 增加 `approvalMode?: ProjectApprovalMode`。
- `command-guard.ts` 新增纯函数：

  ```ts
  export function approvalDecision(
    mode: ProjectApprovalMode,
    scan: CommandScan,
    remembered: boolean
  ): 'run' | 'ask'
  ```

  - 非 dangerous → `run`
  - `full` → `run`
  - `opaque` → `ask`
  - 任一 `firstTokens` 命中 `RED_LINE` → `ask`（用 `some`，覆盖 `ls; sudo rm` 这类混合段）
  - `auto` → `run`
  - `manual` → `remembered ? 'run' : 'ask'`
- `bash.ts`：用 `approvalDecision` 替换现有 `if (scan.dangerous)` 分支；仅 `ask` 时弹卡片。`auto / full` 下只保留「允许执行 / 拒绝」选项（不给「记住」，因为没有下次询问的必要）；`manual` 保持三选一。

### 6. 渲染层（`SessionTrust.tsx` → `ProjectApproval.tsx`、`store.ts`、设置页、CSS）

- 组件重命名并改造：
  - chip 文案：`手动审批 / 自动审批 / 完全访问 / 未设置`；完全访问加警示色（橙），未设置用弱化样式。
  - 点击展开卡片：标题「如何批准 Agent 的操作?」+ 三行选项（图标、名称、说明、当前项 ✓）+ 底部「清除设置」。
  - 保留现有「点外部关闭」逻辑；草稿或无 cwd 时不渲染。
- `store.ts`：删除默认 `projectTrust`；`setProjectTrust/trustState/clearProjectTrust` 改为 `setProjectApproval/approvalState/clearProjectApproval`；成功 toast 写明「对后续工具调用生效」。
- `Composer.tsx`：引用改名。
- `SettingsDialog.tsx` / `settings/RuntimeTab.tsx`：删除「项目资源信任」整块 UI 与 `RuntimeValues.projectTrust` 字段、保存 patch。
- `styles/composer.css`：沿用 `.trust-wrap/.trust-chip/.trust-menu` 基础样式，新增 `.trust-chip.full`（警示色）、`.trust-option`、`.trust-check`、卡片标题样式；不改动画与层级。

### 7. CLI（`src/cli/index.ts`、`src/cli/slash.ts`）

- 导入换为 `getProjectApproval / setProjectApproval / clearProjectApproval / isProjectApproved / hasProjectResources`。
- `mcpHost.reload`、`reloadPromptTemplates` 的信任判断改用 `isProjectApproved(cwd)`。
- `/trust`：
  - `manual|auto|full` → 设置并 `reloadPromptTemplates(false)` + `mcpHost.reload(cwd, true)`；
  - `reset` → 清除并 reload `false`；
  - 兼容 `allow → manual`、`deny → reset`（打印一行提示）；
  - 无参输出：当前模式、项目资源是否存在、目录；
  - 用法同步到 `slash.ts`。

### 8. 测试（`scripts/smoke.ts`）

- 改写 `[40] 项目资源信任`：v1 迁移（`true → manual`、`false` 丢弃）、set/clear、`isProjectApproved`、AGENTS.md 门控。
- 新增 `[51] 审批模式`（表驱动，不真正执行危险命令）：
  - `manual`：未记住 → ask；allowlist 记住 → run
  - `auto`：普通危险（`git push --force`）→ run；红线（`rm -rf`）→ ask；opaque（`ls > out.txt`）→ ask
  - `full`：红线与 opaque 均 run
  - 混合段 `ls; sudo rm -rf x` → ask
- 回归 `npm run verify`（typecheck / build / smoke / electron / ui）。

### 9. 文档（`README.md`）

- 删除配置表中 `projectTrust` 行（约 241 行）。
- 重写 7.5 项目信任段（约 456-464 行）：三档审批模式、按项目保存、unset 不加载资源、CLI `/trust manual|auto|full|reset`。
- 交互约定/命令清单（约 604 行）同步用法。
- 稳定性设计里的信任条目改为审批模式描述。

## 验证

1. `npm run typecheck && npm run build && npm run smoke`，再跑完整 `npm run verify`。
2. 手动验证：
   - 新项目未设置 → chip 显示「未设置」，AGENTS.md 不生效，危险命令仍询问；
   - 切到「自动审批」→ 非红线危险命令直接执行，`rm -rf` 仍弹卡片；
   - 切到「完全访问」→ 红线命令也直接执行，chip 变警示色；
   - 切换项目 → 各自模式互不影响；
   - 设置 → 运行里不再有「项目资源信任」。
3. 迁移验证：手工写一份 v1 `trust.json`（`decisions: { <cwd>: true }`），启动后 chip 显示「手动审批」。

## 风险与边界

- 运行中切换模式：命令审批按「下一步」生效；项目资源与 MCP 通过 setter 立即 reload，已产生的那一次模型请求不变。
- 同项目多会话共享 canonical cwd：setter 返回新状态，当前 chip 立即刷新；其它已打开会话在切换会话/目录时刷新（单窗口足够）。
- unset 不再有全局回退，属于有意的行为变更；README 会明确写出。
- 本次不引入跨进程文件锁（沿用现有 trust.json 写法），只保留原子写；桌面与 CLI 并发改同一项目属于极端情况。
