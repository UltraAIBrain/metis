import { presetById } from '../shared/providers'

/**
 * CLI 登录入口的内置候选。
 *
 * 桌面端的模型列表来自各家 /models 接口；CLI 首次配置时还没有缓存，
 * 这里给出少量常用模型作为开箱候选，仍允许用户手输其它模型名。
 */
export interface LoginProviderPreset {
  profileId: string
  short: string
  label: string
  models: string[]
  /** OpenAI Codex 走浏览器 OAuth，而不是 API Key */
  oauth?: boolean
  note?: string
}

function define(profileId: string, models: string[], oauth = false): LoginProviderPreset {
  const preset = presetById(profileId)
  return {
    profileId,
    short: preset?.short ?? profileId,
    label: preset?.label ?? profileId,
    models,
    oauth,
    note: preset?.note
  }
}

export const LOGIN_PROVIDER_PRESETS: LoginProviderPreset[] = [
  define('openai-codex', ['gpt-5.2-codex', 'gpt-5.2', 'gpt-5.1-codex', 'gpt-5.1', 'gpt-5'], true),
  define('zai', ['glm-5.3', 'glm-5.3-flash', 'glm-4.6', 'glm-4.5']),
  define('zai-coding', ['glm-5.3', 'glm-5.3-flash', 'glm-4.6']),
  define('deepseek', ['deepseek-chat', 'deepseek-reasoner'])
]

export function loginProviderById(id: string): LoginProviderPreset | undefined {
  return LOGIN_PROVIDER_PRESETS.find((provider) => provider.profileId === id)
}

/** z.ai / z-ai / openai / codex 等常用写法统一到档案 id。 */
export function normalizeLoginProvider(raw: string): string {
  const id = raw.trim().toLowerCase()
  if (id === 'openai' || id === 'codex' || id === 'chatgpt') return 'openai-codex'
  if (id === 'z.ai' || id === 'z-ai') return 'zai'
  if (id === 'z.ai-coding' || id === 'z-coding') return 'zai-coding'
  if (id === 'deep-seek') return 'deepseek'
  return id
}
