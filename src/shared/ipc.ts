/** IPC 通道名，主进程与 preload 共用，避免字符串写错。 */
export const IPC = {
  bootstrap: 'app:bootstrap',
  configSave: 'config:save',
  sessionCwd: 'session:cwd',
  pickDir: 'dialog:pick-dir',
  logsOpen: 'logs:open',
  /** 打开（必要时创建）SOUL.md 人格文件 */
  soulEdit: 'soul:edit',
  sessionList: 'session:list',
  sessionLoad: 'session:load',
  sessionNew: 'session:new',
  projectList: 'project:list',
  projectCreate: 'project:create',
  projectRename: 'project:rename',
  projectToggle: 'project:toggle',
  projectDelete: 'project:delete',
  projectReveal: 'project:reveal',
  sessionDelete: 'session:delete',
  sessionRename: 'session:rename',
  sessionFork: 'session:fork',
  sessionClone: 'session:clone',
  sessionSwitch: 'session:switch',
  sessionLabel: 'session:label',
  /** 设置当前项目的审批模式（manual / auto / full） */
  projectApproval: 'project:approval',
  /** 查询当前项目绑定的审批模式与资源状态 */
  projectApprovalState: 'project:approval-state',
  sessionModel: 'session:model',
  sessionThinking: 'session:thinking',
  sessionPin: 'session:pin',
  sessionReveal: 'session:reveal',
  sessionTrajectory: 'session:trajectory',
  /** 轨迹数据（不弹保存框，面板内检查器用） */
  sessionTrajectoryData: 'session:trajectory-data',
  /** 上下文压缩：当前分支总结成摘要 → 切到摘要新分支 */
  sessionCompact: 'session:compact',
  chatSend: 'chat:send',
  chatTakeQueue: 'chat:take-queue',
  chatAbort: 'chat:abort',
  /** 重试上一步（叶子是失败的 assistant 消息时回退一格重新生成） */
  chatRetry: 'chat:retry',
  /** ask 工具：渲染层把用户的选择回填给等待中的提问 */
  askAnswer: 'ask:answer',
  /** MCP elicitation：渲染层把一次性表单的答案回填给等待中的反向请求 */
  mcpElicitAnswer: 'mcp:elicit-answer',
  attachmentStage: 'attachment:stage',
  attachmentDiscard: 'attachment:discard',
  attachmentPick: 'attachment:pick',
  workspaceOpen: 'workspace:open',
  workspaceChanges: 'workspace:changes',
  workspaceDiff: 'workspace:diff',
  workspaceFileOpen: 'workspace:file-open',
  /** 面板内嵌：目录树懒加载（单层列表） */
  fsList: 'fs:list',
  /** 面板文件预览：HTML 渲染用的本地回环地址（静态服务器） */
  previewUrl: 'preview:url',
  /** 输入区 @ 引用：按名字搜工作目录里的文件 */
  fsSearch: 'fs:search',
  /** 输入区 @ 引用：读取工作目录内的文本文件（发送时内联为附件） */
  fsRead: 'fs:read',
  /** 面板内嵌终端：持久 shell（spawn 幂等 / 写行 / 取历史 / 关闭）+ 输出事件流 */
  termSpawn: 'term:spawn',
  termWrite: 'term:write',
  termData: 'term:data',
  termKill: 'term:kill',
  termEvent: 'term:event',
  modelsFetch: 'models:fetch',
  /** OpenAI OAuth：拉起浏览器登录 / 退出登录（凭据只存主进程） */
  oauthLogin: 'oauth:login',
  oauthLogout: 'oauth:logout',
  pluginsList: 'plugins:list',
  pluginsInstall: 'plugins:install',
  pluginsInstallGithub: 'plugins:install-github',
  pluginsToggle: 'plugins:toggle',
  pluginsRemove: 'plugins:remove',
  pluginsReload: 'plugins:reload',
  pluginsOpenDir: 'plugins:open-dir',
  mcpStatus: 'mcp:status',
  mcpReload: 'mcp:reload',
  mcpAuthorize: 'mcp:authorize',
  /** 技能管理（设置 → 技能）：列表 / 读取 / 保存 / 删除 */
  skillsList: 'skills:list',
  skillsRead: 'skills:read',
  skillsWrite: 'skills:write',
  skillsDelete: 'skills:delete',
  /** 定时任务：到点把 prompt 注入指定会话 */
  scheduleList: 'schedule:list',
  scheduleCreate: 'schedule:create',
  scheduleUpdate: 'schedule:update',
  scheduleRemove: 'schedule:remove',
  /** 跨会话全文检索（起始页搜索框） */
  sessionSearch: 'session:search',
  /** 内嵌浏览器：guest 的 window.open → 渲染层开新浏览器选项卡（{ guestId, url }） */
  browserOpenTab: 'browser:open-tab',
  event: 'agent:event',
  menuAction: 'menu:action'
} as const
