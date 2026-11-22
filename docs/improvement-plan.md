# Metis 改进实施方案（基于 codex-rs 架构分析）

> 依据：对 `codex-rs`（OpenAI Codex CLI，170+ crate）的深读分析 + Metis 两轮代码 review（合计 10 高 / 26 中 / 60+ 低）。
> 原则：**只借鉴机制，不搬运复杂度**。Metis 的取向（零运行时依赖、少而正交的工具、双端共用纯 Node 内核）不变。
>
> ## ✅ 实施状态（2026-11-22）
>
> **P0–P5 已全部落地**（smoke [45]–[48] 四个新场景守护），`npm run verify` 全绿。三项延期，各有明确结论：
>
> 1. **TurnItem 规范事件重构（原 P2.3）→ 延期**：现有 48 场景与双端消费者全部断言在 legacy 事件上，
>    无新能力等在它后面。引入"无人消费的规范层"是负资产；等第一个需要 item 语义的功能出现再做
>    （届时按"新事件并行发射、旧事件保留"迁移，双跑一个版本）。
> 2. **fork 按引用（原 P3.2）→ 评估后不做，记录架构结论**：Codex rollout 是**线性** JSONL
>    （一个文件 = 一条完整历史），字节偏移引用成立；Metis 的会话文件是**树**（消息带 parentId，
>    分支交织在同一文件），"当前分支前缀"不是连续字节区间——按引用需要逐条目的偏移索引加跨文件
>    路径解析，复杂度与全量拷贝相当而正确性风险更高。**结论：树形格式下 clone-by-copy 是正解**；
>    ord 序号保留（增量恢复/未来线性化仍有用）。
> 3. **流式两区域渲染（原 P5.1 的 Markdown 部分）→ 以分块 memo 落地**：`parseStreaming` 缓存
>    最后空行边界前的稳定前缀（围栏奇偶校验防跨块），流式 O(n²) → O(尾部)；rAF delta 批量
>    此前已存在（`queueLiveDelta`），确认无需重复建设。
>
> 实施过程中另修复三个存量真 bug：`closeAll` 清 loadedKey（同配置重载全量重连）、
> `resources/prompts` 列表 120s 超时拖慢每次 run、`cancelElicitsForSession` 预删除导致 promise 永不兑现。

## 0. 总纲：从 Codex 学到的四条元原则

1. **语义先行**：先把边界写成注释/类型（"投递≠已读"、"declined 既不记录也不排队"、"同步才有控制权"），再写实现。
2. **协议即边界**：UI（渲染层/CLI）永不直接触碰内核状态，一切经显式协议；进程内与跨进程走同一套语义。
3. **JSONL 是唯一事实源**：索引、缓存、UI 状态都是可重建的派生物；任何"改写历史"的操作都改为"追加记录"。
4. **失败显式化**：fail-closed——不可解释的失败升级给用户，而不是静默降级或静默重试。

---

## 1. 机制映射总表（Codex → Metis）

| Codex 机制 | 出处 | Metis 落点 | 治愈的问题 |
|---|---|---|---|
| 提交模式分型 `StartOrSteer/StartIfIdle`，declined 不入队 | `codex_thread.rs:644-740` | `chat:send` 返回 `Started/Steered/Declined{reason}` | RPC `take_queue` 竞争（M-CLI）、僵尸队列残留态 |
| `expected_turn_id` + `client_message_id`（乐观并发+幂等） | `turn/steer` 协议 | send/steer 携带 `expectedRunId` 与客户端消息 id | steer 打到错误 run、IPC 重发重复 |
| run 结束三检查（终态错误/预算尽/被打断→保留 pending 返回） | `tasks/regular.rs:140-176` | runner loop 收尾（runId 守卫已做，补 UI 提示） | H5 残留态、M13 附件复验丢消息 |
| 审批/elicitation/输入统一 pending map（oneshot+callId） | `state/turn.rs:112-127` | 合并 `ask.ts` + `mcp-elicit.ts` 为通用 `pending.ts` | 两套桥的语义漂移、M9 类型问题 |
| serialization scope 写进方法表 | `app-server-protocol/common.rs:129` | `ipc.ts` 每通道声明 `per-session/global-serial/concurrent` | 渲染层一组竞态（M16、折叠回滚等） |
| 错误四档 `never/serverDirected/backoff/fallbackTransport` | `protocol/error.rs:481-560` | `errors.ts` 增加 `data` 结构化载荷；408→可重试 | L3/L7/L12（providers 低危组） |
| MCP 连接键含认证代数 + 租约 + 失败即杀 | `codex-mcp/connection_pool.rs:76` | `mcp.ts` reload 串行化 + 连接注册表 | H1/H2/H3（MCP 高危组） |
| OAuth 不在请求路径内（授权是显式用户动作） | codex 采样链路 | 401→发 `mcp_auth_required` 事件，标记 server 待授权 | H4（阻塞 run 300s） |
| 单写者 actor + newline 自愈 + ordinal | `rollout/recorder.rs` | session.ts 行格式升级（§4） | 崩溃半行、fork 全量拷贝 |
| Reverse scanner（尾读求最新状态） | `rollout/reverse_jsonl_scanner.rs` | 通用 `tailOf(sessionId, bytes)` | resume/搜索 O(全文件) |
| CompactedItem 自足恢复单元 | `history/lib.rs:561-581` | 压缩摘要消息带 envelope 元数据 | M12 半写回滚、压缩后 usage 断层 |
| 命令静态判定 + 危险启发式 + 深度封顶 + amendment 红线 | `execpolicy/` + `is_dangerous_command.rs` | `tools/bash.ts` 前置筛查（自研保守分词器，零依赖） | 无沙箱下的降级防线 |
| deny-read 不可升级 | `tools/sandboxing.rs:296-305` | 工作区内敏感文件清单（可配置） | 凭据面收敛 |
| 两区域流式渲染 + 帧合并 | `tui/streaming/` + `FrameRequester` | MessageList 只重渲尾部块 + store rAF 批量 flush | 流式 O(n²) 卡顿 |
| 线程空闲卸载 | `thread_lifecycle.rs` | SessionStore LRU 逐出（保留活跃+最近 N） | 多会话内存增长 |
| 角色只降不升 | `agent/role.rs:88-102` | task 子类型裁剪表加"不可开启"约束 | 白名单漂移 |

---

## 2. Phase 0 —— 合入在途批次（0.5 天，先决条件）

当前工作区有 69 文件、1 万行已验证（`npm run verify` 全绿）但被 Mimosa 预提交钩子拦截的变更。**后续所有阶段都叠在这批之上。**

- [ ] 放行钩子后 `git commit -F .git/METIS_COMMIT_MSG.txt`（信息已备好）
- [ ] 或按你的节奏拆分提交；关键是先落一个干净的基线

---

## 3. Phase 1 —— 生命周期与并发正确性（1~2 周，修完两轮 review 的剩余高危）

**目标**：把"MCP 高危组"和"runner 三连"全部收口。这批不引入新概念，纯修复，但修复方式按 Codex 的语义写。

### 3.1 MCP 宿主整治（H1/H2/H3/H4/M1/M2/M5/M6/M7/M10）

`src/main/mcp.ts`：

1. **reload 串行化**（治 H1 跨项目信任泄漏）：
   ```ts
   private reloadChain: Promise<void> = Promise.resolve()
   reload(cwd, trusted) { const next = this.reloadChain.then(() => this.doReload(cwd, trusted)); this.reloadChain = next.catch(() => {}); return next }
   ```
   连接注册表键从 `name` 改为 `name + configHash + authGeneration`（authGeneration 在 token 刷新时 +1），杜绝陈旧连接复用。
2. **connect 失败即杀**（治 H2 进程泄漏）：`connect()` 全部 reject 路径补 `child.kill()`；`before-quit` 清单加 `mcpHost.closeAll()`（治 M2）。
3. **tokenEndpoint 修复**（治 H3 永久 401）：`beginOAuth` 成功时把 token endpoint 写进 `http.oauth`；401 重试条件改为 `!accessToken || tokenExpired`。
4. **OAuth 移出请求路径**（治 H4 阻塞 300s）：connect 遇 401 → 记 `needsAuth` 状态 + 发 `mcp_auth_required {server, authUrl}` 事件 → 该 server 标记为不可用但**不阻塞 run**；用户从设置/状态栏点授权才走 beginOAuth。
5. **stdio 子进程环境过滤**（治 M10 凭据泄漏）：复用 `bash.ts` 的 `shellEnv()`（剔除 KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL）。
6. **Windows `.cmd` 解析**（治 M5）：spawn 前探测 `command` / `command.cmd`（`where` 一次并缓存）；找不到时报可读错误并提示写全名。
7. **openExternal 只放行 http(s)**（治 M6）；非 Electron 回退不再用 `cmd /c start`，改 `rundll32 url.dll,FileProtocolHandler`（无元字符解释）。
8. **capabilities 修正**（治 M3）：initialize 声明 `{ sampling: {}, elicitation: {} }`（去掉无意义的 resources/prompts 客户端声明），protocolVersion 升到支持 elicitation 的版本；M4（GET 事件流）在验证服务端行为后再决定，先在 README 标注已知限制。
9. **两处 unhandledRejection**（治 M8）：`handleServerRequest` 的 catch 内再包一层；SSE POST 失败路径清理孤儿 `waiting`。
10. **elicitation 值类型**（治 M9，与 §3.2 合并做）：`McpElicitField` 加 `valueType: 'string'|'number'|'boolean'`（从 requestedSchema 推断），提交时转换。

**验收**：smoke 新增 [45] MCP 失败路径：坏 command 不留进程、reload 并发不串、401 不阻塞 run、token 过期后刷新可达。

### 3.2 pending 统一（合并 ask/elicit 桥）

新文件 `src/main/agent/pending.ts`：

```ts
/** 一切"等用户/等外部"的统一注册表：ask、MCP elicitation、未来的审批。 */
interface PendingRequest<T> { callId; sessionId; kind; created; timeoutMs; resolve; reject }
class PendingRegistry {
  create<T>(...): Promise<T>        // 超时统一管理（ask 10min / elicit 9min → 各 kind 默认值）
  answer(callId, value): boolean    // 迟到/未知 callId 返回 false
  cancelAll(sessionId, reason)      // run_end/会话删除时统一收口
  queueOf(sessionId): PendingRequest[]  // UI 队列视图（按会话分组）
}
```
`ask.ts` 与 `mcp-elicit.ts` 改为薄封装。语义对齐 Codex `state/turn.rs`：**每类等待都是 callId 键控的一次性通道，turn 结束竞态统一映射为 cancel**。

**验收**：现有 ask/elicit smoke 全部不改动行为地通过；新增"run_end 时未决表单统一取消"场景。

### 3.3 runner 三连修复（M11/M12/M13）

`runner.ts`：

1. `switchBranchWithSummary`：无兄弟分支时**直接报错返回**（不写摘要、不白付模型调用）；发 `run_start/run_end`（UI 可见、Esc 可达）；finally 的自动续跑加 `!aborted` 守卫（对齐 `compact()`）。
2. `autoCompactRun` 半写回滚：`appendRoot` 成功后 clone 失败时，除了 `setLeaf` 回指，再补一条 warn notice 告知"分支可能残留半条记录"（诚实优于装没事）；`setLeaf` 自身失败时错误合并上报。
3. steering 注入的附件复验（M13）：`validAttachmentsFor` 抛错改为**捕获→该条 steering 落盘为带错误标注的消息→跳过注入继续 run**，不再整 run 报错丢消息。

### 3.4 其余散件

- **H7**（CLI resize 漏 `restoreHistory`）：`cli/index.ts` resize 分支补一行；顺手补一个"登录面板期间 resize 后历史可用"的回归用例。
- **M14**（RPC shutdown）：`done()` 前先 `runner.abortAll()`；`headlessSink` 置 null 后 renderEvent 检查 rpc 模式改写 stderr。
- **M15**（/copy GBK）：Windows 分支改 `powershell -command Set-Clipboard`（stdin UTF-8→PS 内部转换），或 `clip` 前探测代码页 65001。
- **M16**（bootstrap 重放重复）：`store.ts` 重放前按 `message.id` 对快照去重（Set 一把梭）。
- **B2**（trust 大小写）：`trust.ts` 的 `canonical` 对齐 `projects.ts` 的 `pathKey`（win32 转小写）。
- **N7**（sampling 串台）：mcp.ts 的 sampling/elicitation handler 把"发起会话的 sessionId"随连接注册表传回（`conn.ownerSessionId`），不再 `runningIds()[0]` 猜。
- **N5/N6**（config 双写/注销复活）：config.json 的读写也包进 `withFileLock`（桌面/CLI 共用）；`oauthLogin` 保存 LoginHandle，`clearOAuth` 时先 `cancel()`。

---

## 4. Phase 2 —— 协议化：内核/UI 边界正式化（1~2 周）

**目标**：把"渲染层 IPC + CLI RPC"收敛为一套显式协议。这是 Codex 最值得抄的架构决策——**TUI、exec、IDE 都是协议客户端，内核永不被 UI 直接触碰**。Metis 已天然接近（preload 窄接口 + CLI headless），缺的是纪律和类型。

### 4.1 提交模式与幂等（治 take_queue 竞争的根）

`chat:send` 入参增加 `expectedRunId?` 与 `clientId?`（渲染层生成的消息 id），返回值细化为：

```ts
type SendOutcome =
  | { type: 'started'; runId: string; message: Message }
  | { type: 'steered'; runId: string }
  | { type: 'followUpQueued'; queuedId: string }
  | { type: 'declined'; reason: 'busy-compacting' | 'expected-run-mismatch' | 'session-missing' }
```

**declined 不落盘、不入队**（Codex 铁律）。`expectedRunId` 不匹配时 decline——客户端自己决定重试还是提示。`clientId` 幂等：同一 clientId 二次到达返回首次结果（IPC 重发/重连安全）。RPC `take_queue` 与 runner 自动续跑的竞争随之消失：take 只取"未被任何 run 认领"的条目。

### 4.2 serialization scope（声明式并发）

`ipc.ts` 新增包装器：

```ts
serial('session', channel, handler)   // 同会话串行：chat:*、session:fork/switch/retry/compact
serial('global', channel, handler)    // 全局串行：config:patch、project:*、mcp:reload
concurrent(channel, handler)          // 只读：*:list、status、search
```
实现是一个 per-key promise 链（约 20 行），handler 不变。渲染层 `store.ts` 的出站请求按同语义排队（现有 `navigationSeq`/`sessionRevisions` 逐步退役为兜底）。

### 4.3 事件协议：canonical TurnItem + 旧事件适配

`shared/types.ts` 定义规范条目模型（对齐 Codex `items.rs` 的方向）：

```ts
type TurnItem =
  | { kind: 'userMessage'; id; text; attachments? }
  | { kind: 'agentMessage'; id; text }
  | { kind: 'commandExecution'; id; command; exitCode?; durationMs? }
  | { kind: 'toolCall'; id; tool; input; outcome? }
  | { kind: 'fileChange'; id; path; additions; removals }
  | ...
// 事件收敛为 item.started / item.completed / item.delta / item.update + 少量生命周期事件
```
现有 `message_added`/`tool_start`/`tool_end`/`tool_update` 由 `legacyEvents.ts` 的单向适配器从 TurnItem 生成（老消费者不改）。**新增能力只加 item kind**，协议不再横向膨胀（当前 AgentEvent 已 30+ 变体）。

### 4.4 错误契约

`AgentFailure` 增加 `data?: Record<string, unknown>`；CLI `--json`/`--rpc` 输出统一 `{code, kind, message, retryable, data}`。重试档位补齐：408→backoff；`Retry-After: 0` 加最小延迟抖动；400 降档循环把实际肇事参数也纳入可剔除集（按错误消息里的字段名匹配）。

**验收**：smoke [46] 协议契约：send outcome 全类型、declined 不落盘、clientId 幂等、scope 串行顺序断言；electron-smoke 的 UI 断言迁移到 TurnItem 适配层下不变绿。

---

## 5. Phase 3 —— 存储进化（1 周）

**目标**：向 Codex rollout 的三个核心性质靠拢——**崩溃安全、fork 不拷贝、最新状态 O(尾)**。

### 5.1 JSONL 行格式升级（向后兼容读）

```
{"ts":"...","ord":42,"item":{...现有消息结构...},"meta":{...可选侧车...}}
```
- `ord`：会话内单调序号（打开文件时尾读最后一条恢复，对齐 `ordinal.rs`）。
- `meta` 侧车：压缩标记（`{compaction:{windowId, previousLeafId, keptCount, usage}}`）、`retainAcrossWindows`、来源标注。**模型可见内容与 harness 元数据分层**（对齐 `ResponseItemEnvelope`）。
- 读取器同时接受旧格式（无 ts/ord 的裸消息）——渐进迁移，写入新格式、读双格式。

### 5.2 fork/clone 改引用

`session.clone()` 当前全量复制消息。改为新会话 meta 记 `prefix: {sessionId, endOrd, endByteOffset}`，读取时先读父文件前缀再拼自己的增量（校验：前缀尾字节必须是 `\n`、ord 连续）。压缩摘要天然只需引用被压缩区间。

### 5.3 尾读基础设施

`SessionStore.tailOf(sessionId, maxBytes)`：按字节读尾部再解码（`session-search.ts` 已有原型，收敛进来）。消费方：resume 恢复 ord、`sessionList` 标题推导、跨会话搜索、`view()` 缓存失效后的快速重载。

### 5.4 锁与崩溃卫生

- `withFileLock` 的 `Atomics.wait` 阻塞主线程（B1）：短期把 `timeoutMs` 降到 1500ms 并在超时错误里提示"另一端（CLI/桌面）可能正在写"；中期改异步锁（promise 队列 + 目录锁只做跨进程互斥探测，等待用 setTimeout 让出事件循环）。
- 僵尸锁回收竞态：回收前对比锁目录 mtime 二次确认（stat→sleep 50ms→再 stat 不变才 rm）。
- 追加前 newline 自愈：`ensureNewlineTerminated()`（半行防御）。
- `subagents.jsonl` 追加纳入同一把会话锁。

**验收**：smoke [47] 存储升级：新旧格式混读、fork 引用后 view 与全量拷贝等价、kill -9 模拟（写一半的行）下次打开自愈、双进程锁互斥。

---

## 6. Phase 4 —— 无沙箱的安全降级防线（1~2 周）

**目标**：Codex 六层防线里，把"判定层"完整搬来（它不依赖 OS），"强制层"用诚实降级替代。核心思想：**判定与强制分离——静态判定只决定"要不要问用户"，被打穿最多多一次提示，而不是一次事故**。

### 6.1 bash 前置筛查（`tools/bash.ts`）

1. **保守命令拆解**（自研 ~60 行，零依赖，对齐 `shell-command/bash.rs` 的白名单思路）：
   - 仅当整条命令由纯单词命令 + `&&` `||` `;` `|` 连接时才拆段；遇到括号/重定向/命令替换/反引号/`$()` → 整条视为一个不可拆单元。
   - 每段提取首 token（处理 `sudo`/`env VAR=x` 前缀包装，深度封顶 8 层，超限按危险处理）。
2. **危险启发式**：`rm -f/-rf`、`sudo`、`chmod 777`、`git push --force`、注册表/计划任务写入……匹配 → 不直接执行，走 ask 工具弹确认（复用现有卡片）。
3. **amendment 记忆**：用户选"本次通过并记住"时，把该命令首 token 前缀写进项目 `.metis/allowlist.json`；**红线清单永不入内**：`bash -c`、`sh -c`、`python -c`、`node -e`、`sudo`、`rm`、`powershell -command` 等解释器入口（提案前校验规则能覆盖全部拆段）。
4. **deny-read 清单**：`read` 工具对工作区内敏感文件（`.env*`、`*.pem`、`*credential*`、`.git/config` 带 token 的行）默认脱敏/拒绝，可在设置关闭——对齐 Codex "deny-read 是唯一不能升级获得的东西"。

### 6.2 网络面

- `fetch` 工具：解析 URL → DNS 解析 → IP 分类（私网/回环/链路本地/169.254.169.254 一律拒，DNS 失败也拒）；重定向每跳复检（N10）。
- MCP HTTP/未来任何出网默认同规则。

### 6.3 资源卫生（对齐 `exec.rs` 教训）

- bash：IO 排空超时 2s（孙进程继承管道挂死的教训）；stdin 喂 `/dev/null` 可选项。
- 输出上限已有（200KB 落盘）；补齐：`ensureOk` 读错误体加超时；`[DONE]` 后 `reader.cancel()`。

**验收**：smoke [48] 命令筛查：拆段正确性表驱动用例、危险命令触发 ask、amendment 红线、deny-read、fetch 内网拒绝。

---

## 7. Phase 5 —— 体验与性能（1 周）

1. **流式渲染两区域**（治 O(n²)）：`Markdown.tsx` 流式期间只重解析**最后一个块**（按最后一个 `\n\n` 切分，前缀块 memo 命中）；`store.ts` 的 delta 事件用 rAF 合并批量 flush（对齐 FrameRequester 思路，~15 行）。
2. **终端解码**：`gbkMode` 拆成 stdout/stderr 各自的流级标志；GBK lead 字节跨 chunk 缓冲（识别 0x81-0xFE）。
3. **成本估算**：Usage 增加 `cachedInput`（OpenAI `prompt_tokens_details.cached_tokens` / Anthropic `cache_read_input_tokens`），计价 0.1x；pricing Map 键加 profileId。
4. **杂项**：StartScreen 搜索清空时 `seq++`；FilesPane 目录失败可重试；`localhost:3000` 导航修正；SessionModelPicker 复用 `shared/providers.ts` 的 `isLocalHost`；App 拖拽期间跳过 state 回写。

---

## 8. Phase 6 —— 前瞻（按需启动，不排期）

| 方向 | Codex 对应 | 何时启动 |
|---|---|---|
| 多代理升级（角色只降不升 + 注册表约束 + RAII 名额） | `agent/registry.rs` / `role.rs` | task 工具使用频率高、需要并行写隔离时 |
| 配置层栈（precedence + 项目层 denylist + origins） | `config/loader` | 引入 `.metis/settings.json` 更多项目级配置时 |
| 会话空闲卸载 | `thread_lifecycle.rs` | 会话数常驻 >30 或内存成为问题时 |
| hooks 扩展（PreModelRequest / Stop）| `hooks/engine` | 插件生态出现审计/脱敏需求时 |
| 工具搜索（BM25 延迟工具） | code-mode `tool_search` | 工具总数（含 MCP）>30 时 |
| SQLite 索引 | `state/` | JSONL 全文搜索成为瓶颈时（目前够用） |

### 明确不做的（与 Metis 取向冲突）

- OS 级沙箱（seccomp/AppContainer）——Electron/TS 无先例收益，用 §6 的判定层 + 诚实提示替代，README 已如实标注边界。
- 移除 chat-completions 协议（Codex 删了 `wire_api="chat"`）——Metis 面向多厂商兼容网关，双协议是产品需求。
- 完整 JSON-RPC app-server 进程模型——Metis 的 IPC + headless RPC 已覆盖双端；只吸收其协议纪律（Phase 2）。
- 子代理进程化 / 消息板 / 云端身份——超出"极简本地代理"定位。

---

## 9. 里程碑与度量

| 阶段 | 工作量 | 出口标准 |
|---|---|---|
| P0 合入 | 0.5d | 基线 commit 落库 |
| P1 正确性 | 1~2 周 | 两轮 review 的高/中危清零；smoke [45] |
| P2 协议化 | 1~2 周 | send outcome/scope/幂等上线；smoke [46] |
| P3 存储 | 1 周 | 新行格式 + fork 引用 + 尾读；smoke [47] |
| P4 安全 | 1~2 周 | 命令筛查 + deny-read + 网络分类；smoke [48] |
| P5 体验 | 1 周 | 流式重渲仅尾块；长消息渲染不再随长度卡顿 |

每个阶段的 smoke 编号连续递增，全部纳入 `npm run verify`——**Codex 工程方法里最该天天用的那条：改语义先改（或补）测试，让验证管道替你守边界**。

---

## 附：本次方案的边界

- 本文档不改动任何运行时代码；Phase 0 完成前工作区仍是"已暂存待提交"状态。
- 各 Phase 相互独立可单独中止；P1 优先级最高（都是已实证的 bug），P2 决定后续三年的可维护性。
