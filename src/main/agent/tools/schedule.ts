import type { AgentTool, ToolContext, ToolResult } from './types'
import { asOptionalBool, asString, ToolError } from './util'
import { createSchedule, listSchedules, removeSchedule, updateSchedule } from '../../scheduler'

/**
 * schedule：在会话中管理定时任务（cron 到点把一条 prompt 注入本会话）。
 * 创建的任务绑定当前会话；只允许对本会话的任务做修改/删除——
 * 跨会话的管理走 设置 → 自动化。到点触发走 runner.send（运行中即 steering 排队）。
 */
export const scheduleTool: AgentTool = {
  spec: {
    name: 'schedule',
    description:
      'Manage scheduled tasks for THIS session: at fire time a cron expression injects a prompt into the conversation ' +
      '(queued as steering while a task runs, starts immediately when idle). ' +
      'Use it when the user asks for recurring/recurring-time reminders or checkups: ' +
      '"每天早上9点检查邮件", "每周五下午运行构建". ' +
      'cron is the classic 5-field local-time expression: 分 时 日 月 周. Examples: "0 9 * * *" = daily 09:00; ' +
      '"30 14 * * 5" = Fridays 14:30; "*/15 * * * *" = every 15 minutes; "0 9 1 * *" = 1st of month 09:00. ' +
      'Actions: list = tasks bound to this session; create = name + cron + prompt (prompt is what the model receives at fire time — write it as a self-contained instruction); ' +
      'update = change name/cron/prompt or enable/disable by id; delete = remove by id. ' +
      'update/delete only work on this session\'s tasks; cross-session management lives in 设置 → 自动化.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'create', 'update', 'delete'],
          description: 'list / create / update / delete — see description.'
        },
        name: { type: 'string', description: 'Short task name for create (e.g. "每日邮件检查"). Required for create.' },
        cron: {
          type: 'string',
          description:
            '5-field cron (分 时 日 月 周), local time. Required for create; optional for update. Examples: "0 9 * * *", "30 14 * * 5", "*/15 * * * *".'
        },
        prompt: {
          type: 'string',
          description:
            'Prompt injected into the conversation at fire time — write it as a self-contained instruction the model can act on without extra context. Required for create; optional for update.'
        },
        id: { type: 'string', description: 'Task id for update/delete (from list). Required for those actions.' },
        enabled: { type: 'boolean', description: 'update: enable or disable the task without deleting it.' }
      },
      required: ['action'],
      additionalProperties: false
    }
  },

  async run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const action = asString(input, 'action', { required: true })
    const sessionId = ctx.sessionId
    if (!sessionId) throw new ToolError('当前执行器没有会话上下文，无法管理定时任务')

    if (action === 'list') {
      const mine = listSchedules().filter((t) => t.sessionId === sessionId)
      if (!mine.length) {
        return { content: '本会话还没有定时任务。需要周期性提醒或检查时用 create 创建。', isError: false }
      }
      const lines = mine.map((t) => {
        const cron = `\`${t.cron}\``
        return `- ${t.id} · ${t.name}${t.enabled ? '' : '（已停用）'} · ${cron} → ${t.prompt.slice(0, 80)}${t.prompt.length > 80 ? '…' : ''}`
      })
      return { content: `本会话的定时任务（update/delete 用 id）：\n${lines.join('\n')}`, isError: false }
    }

    if (action === 'create') {
      const name = asString(input, 'name', { fallback: '' }).trim()
      const cron = asString(input, 'cron', { fallback: '' }).trim()
      const prompt = asString(input, 'prompt', { fallback: '' }).trim()
      if (!name) throw new ToolError('create 需要 name（任务名）')
      if (!cron) throw new ToolError('create 需要 cron（5 段：分 时 日 月 周）')
      if (!prompt) throw new ToolError('create 需要 prompt（到点注入的指令，写成自包含的一句话）')
      const task = createSchedule({ name, cron, prompt, sessionId })
      ctx.log('tool.schedule', { action: 'create', id: task.id })
      return {
        content: `定时任务已创建：\n- ${task.id} · ${task.name} · \`${task.cron}\`\n- 到点注入：${task.prompt}\n注意：到点时这条 prompt 会注入本会话（运行中则排队）。可用 update 修改、delete 删除。`,
        isError: false
      }
    }

    if (action === 'update') {
      const id = asString(input, 'id', { fallback: '' }).trim()
      if (!id) throw new ToolError('update 需要 id（先 list 查看）')
      const owned = listSchedules().some((t) => t.id === id && t.sessionId === sessionId)
      if (!owned) throw new ToolError(`本会话没有这个定时任务：${id}（其他会话的任务请在 设置 → 自动化 管理）`)
      const patch: { name?: string; cron?: string; prompt?: string; enabled?: boolean } = {}
      const name = asString(input, 'name', { fallback: '' }).trim()
      const cron = asString(input, 'cron', { fallback: '' }).trim()
      const prompt = asString(input, 'prompt', { fallback: '' }).trim()
      if (name) patch.name = name
      if (cron) patch.cron = cron
      if (prompt) patch.prompt = prompt
      const enabled = asOptionalBool(input, 'enabled')
      if (enabled !== undefined) patch.enabled = enabled
      if (!Object.keys(patch).length) throw new ToolError('update 没有给出任何要修改的字段')
      const task = updateSchedule(id, patch)
      ctx.log('tool.schedule', { action: 'update', id: task.id })
      return {
        content: `定时任务已更新：\n- ${task.id} · ${task.name}${task.enabled ? '' : '（已停用）'} · \`${task.cron}\`\n- 到点注入：${task.prompt}`,
        isError: false
      }
    }

    if (action === 'delete') {
      const id = asString(input, 'id', { fallback: '' }).trim()
      if (!id) throw new ToolError('delete 需要 id（先 list 查看）')
      const owned = listSchedules().some((t) => t.id === id && t.sessionId === sessionId)
      if (!owned) throw new ToolError(`本会话没有这个定时任务：${id}（其他会话的任务请在 设置 → 自动化 管理）`)
      removeSchedule(id)
      ctx.log('tool.schedule', { action: 'delete', id })
      return { content: `定时任务 ${id} 已删除。`, isError: false }
    }

    throw new ToolError(`未知的 action：${action}`)
  }
}
