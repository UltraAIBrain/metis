import type { McpSamplingPolicy, ProjectTrustPolicy, ShellKind, ThinkingEffort } from '@shared/types'
import { isDraftId, store, useSlice } from '../../store'

export interface RuntimeValues {
  temperature: string
  maxTokens: string
  shell: ShellKind
  thinking: ThinkingEffort
  autoCompact: boolean
  projectTrust: ProjectTrustPolicy
  mcpSampling: McpSamplingPolicy
}

const LEVELS: { id: ThinkingEffort; label: string; hint: string }[] = [
  { id: 'low', label: '低', hint: '快，少花 token' },
  { id: 'high', label: '高', hint: '速度与深度平衡' },
  { id: 'max', label: '极致', hint: '最深推理，最慢' }
]

export function RuntimeTab({
  values,
  onChange
}: {
  values: RuntimeValues
  onChange: (patch: Partial<RuntimeValues>) => void
}): JSX.Element {
  const session = useSlice((state) => state.session)
  return (
    <>
      <div className="field">
        <label>默认思考强度</label>
        <div className="choice-row">
          {LEVELS.map((l) => (
            <button
              key={l.id}
              type="button"
              className={`choice ${values.thinking === l.id ? 'active' : ''}`}
              onClick={() => onChange({ thinking: l.id })}
            >
              <span className="choice-label">{l.label}</span>
              <span className="choice-hint">{l.hint}</span>
            </button>
          ))}
        </div>
        <p className="field-hint">
          新会话的默认值；在会话顶栏可以单独覆盖。对应 <code>reasoning_effort</code>（GLM-5.x / GPT-5.x / o 系列）或{' '}
          <code>output_config.effort</code>（Claude 5.x），不支持该参数的模型会自动忽略。
        </p>
      </div>

      <div className="field-grid">
        <div className="field">
          <label>Temperature</label>
          <input
            type="number"
            min={0}
            max={2}
            step={0.1}
            value={values.temperature}
            onChange={(e) => onChange({ temperature: e.target.value })}
          />
          <p className="field-hint">0 最稳定，越高越发散。</p>
        </div>
        <div className="field">
          <label>输出上限</label>
          <input
            type="number"
            min={0}
            max={200000}
            step={1024}
            value={values.maxTokens}
            onChange={(e) => onChange({ maxTokens: e.target.value })}
          />
          <p className="field-hint">0 = 自动跟随模型上限；思考也计入这里。</p>
        </div>
      </div>

      <div className="field">
        <label>自动压缩</label>
        <div className="choice-row">
          <button
            type="button"
            className={`choice ${values.autoCompact ? 'active' : ''}`}
            onClick={() => onChange({ autoCompact: true })}
          >
            <span className="choice-label">开启</span>
            <span className="choice-hint">接近窗口上限时自动压缩并保留最近消息</span>
          </button>
          <button
            type="button"
            className={`choice ${!values.autoCompact ? 'active' : ''}`}
            onClick={() => onChange({ autoCompact: false })}
          >
            <span className="choice-label">关闭</span>
            <span className="choice-hint">只使用手动 /compact</span>
          </button>
        </div>
        <p className="field-hint">
          仅在一轮正常收尾、队列为空且上下文剩余不足 10% 时触发；原分支完整保留。
        </p>
      </div>

      <div className="field">
        <label>项目资源信任</label>
        <div className="choice-row">
          {([
            ['ask', '询问', '无人确认时拒绝加载'],
            ['always', '总是信任', '自动加载 AGENTS.md 和 .metis/prompts'],
            ['never', '从不信任', '只加载用户级资源']
          ] as const).map(([value, label, hint]) => (
            <button
              key={value}
              type="button"
              className={`choice ${values.projectTrust === value ? 'active' : ''}`}
              onClick={() => onChange({ projectTrust: value })}
            >
              <span className="choice-label">{label}</span>
              <span className="choice-hint">{hint}</span>
            </button>
          ))}
        </div>
        <p className="field-hint">
          项目级 AGENTS.md、.metis/prompts 和项目技能可能影响模型；CLI 可用 /trust allow|deny 按目录决定。
        </p>
        {session?.cwd && !isDraftId(session.id) && (
          <div className="choice-row" style={{ marginTop: 8 }}>
            <button
              type="button"
              className="choice"
              onClick={() => void store.setProjectTrust(true)}
            >
              <span className="choice-label">信任当前项目</span>
              <span className="choice-hint">{session.cwd}</span>
            </button>
            <button
              type="button"
              className="choice"
              onClick={() => void store.setProjectTrust(false)}
            >
              <span className="choice-label">取消当前项目信任</span>
              <span className="choice-hint">下一次运行恢复为未信任</span>
            </button>
          </div>
        )}
      </div>

      <div className="field">
        <label>MCP sampling</label>
        <div className="choice-row">
          {([
            ['ask', '逐次询问', '每次 MCP 请求采样都先确认'],
            ['always', '自动允许', '直接用当前模型响应，消耗额度'],
            ['never', '禁止', '拒绝所有 MCP 采样请求']
          ] as const).map(([value, label, hint]) => (
            <button
              key={value}
              type="button"
              className={`choice ${values.mcpSampling === value ? 'active' : ''}`}
              onClick={() => onChange({ mcpSampling: value })}
            >
              <span className="choice-label">{label}</span>
              <span className="choice-hint">{hint}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="field">
        <label>Shell</label>
        <select value={values.shell} onChange={(e) => onChange({ shell: e.target.value as ShellKind })}>
          <option value="auto">自动（Windows 用 PowerShell）</option>
          <option value="powershell">PowerShell</option>
          <option value="cmd">cmd.exe</option>
          <option value="bash">bash</option>
        </select>
        <p className="field-hint">bash 工具通过它执行命令；改错会导致命令失败。</p>
      </div>
    </>
  )
}
