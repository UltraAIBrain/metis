import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { atomicWriteFile } from './atomic-write'
import { withFileLock } from './file-lock'

import type {
  ConfigPatch,
  ModelOption,
  ProfilePatch,
  Protocol,
  McpSamplingPolicy,
  PreviewAutoOpen,
  PublicConfig,
  PublicProfile,
  ShellKind,
  ThinkingEffort
} from '@shared/types'
import { PRESETS, presetById } from '../shared/providers'
import { paths } from './paths'
import { logger } from './logger'

/** 由主进程注入系统级加解密能力（Electron safeStorage）；纯 Node 环境退化为 base64 + 标记。 */
export interface SecretBox {
  available: boolean
  encrypt(plain: string): string
  decrypt(cipher: string): string
}

export const fallbackSecretBox: SecretBox = {
  available: false,
  encrypt: (p) => `plain:${Buffer.from(p, 'utf8').toString('base64')}`,
  decrypt: (c) => {
    // enc: 是桌面版 safeStorage 的密文，终端版解不开；返回空让上层回落环境变量并记日志
    if (c.startsWith('enc:')) return ''
    return c.startsWith('plain:') ? Buffer.from(c.slice(6), 'base64').toString('utf8') : ''
  }
}

export interface StoredProfile {
  id: string
  label: string
  protocol: Protocol
  baseUrl: string
  apiKey?: string
  keyProtected?: boolean
  /** OAuth 凭据（SecretBox 加密的 JSON 串：access/refresh token + 过期时间 + 账号） */
  oauth?: string
  models?: ModelOption[]
  modelsFetchedAt?: number
}

export interface StoredConfig {
  version: 2
  /** 上次选过的目录，只用来当选择器的默认位置；真正的工作目录在会话上 */
  lastCwd: string
  activeProfileId: string
  profiles: StoredProfile[]
  model: string
  temperature: number
  maxTokens: number
  shell: ShellKind
  /** 思考强度，见 ThinkingEffort */
  thinking: ThinkingEffort
  /** 上下文接近窗口上限时自动压缩；默认开启 */
  autoCompact?: boolean
  /** MCP sampling 授权策略；默认逐次询问 */
  mcpSampling?: McpSamplingPolicy
  /** 工具产出可预览文件时的界面反应；默认只在工具卡片提示 */
  previewAutoOpen?: PreviewAutoOpen
  /** 敏感文件（.env/密钥/凭据类）读取策略；默认拒绝 */
  sensitiveFiles?: 'block' | 'allow'
  lastSessionId?: string
  window?: { width: number; height: number; x?: number; y?: number; maximized?: boolean }
}

/** v1 的旧结构，仅用于迁移 */
interface LegacyConfig {
  version?: number
  workspace?: string
  provider?: Protocol
  model?: string
  temperature?: number
  shell?: ShellKind
  providers?: Record<Protocol, { baseUrl?: string; apiKey?: string; keyProtected?: boolean }>
  lastSessionId?: string
  window?: StoredConfig['window']
}

const ENV_KEY: Record<Protocol, string> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  responses: 'OPENAI_API_KEY'
}

const PROTOCOLS: Protocol[] = ['openai', 'anthropic', 'responses']

function clamp(n: number, min: number, max: number): number {
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min
}

/** 从 JSON.parse 的 SyntaxError 里只提取出错位置（纯数字）。绝不记录消息原文：V8 的错误消息内嵌源码片段，可能带出密钥 */
function jsonErrorPosition(err: unknown): number | undefined {
  const m = /position (\d+)/.exec((err as Error)?.message ?? '')
  return m ? Number(m[1]) : undefined
}

export class ConfigStore {
  private cache: StoredConfig | null = null
  private existedAtLoad = false
  /** 上次读盘失败（非 ENOENT）：此时内存里是默认值，禁止任何写路径落盘覆盖原文件 */
  private readFailed = false
  /** 已告警过「该档案 Key 读不出来」的档案 id（终端版 enc: 密文 / 解密异常），避免每次读取重复刷日志 */
  private encKeyWarned = new Set<string>()

  constructor(private box: SecretBox = fallbackSecretBox, private file = paths.config()) {}

  load(): StoredConfig {
    if (this.cache) return this.cache
    this.existedAtLoad = existsSync(this.file)
    if (!this.existedAtLoad) {
      this.cache = this.defaults()
      return this.cache
    }
    // 读盘与解析要分开：IO 失败（Windows 上杀软/索引器占用、两进程互改名）
    // 不等于内容损坏，绝不能把它当成损坏去备份/回落默认值——那会让随后的写把 defaults 覆盖上去
    let text: string
    try {
      text = readFileSync(this.file, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        // existsSync 之后被另一进程改名/删除：按「尚无配置文件」处理，下次写会重新生成
        this.existedAtLoad = false
        this.cache = this.defaults()
        return this.cache
      }
      this.readFailed = true
      logger.error('config.read_failed', { file: this.file, code: code ?? (err as Error)?.name ?? 'Error' })
      // 仅内存回落默认值供本次运行使用；readFailed 会让所有写路径拒绝落盘
      this.cache = this.defaults()
      return this.cache
    }
    this.readFailed = false
    try {
      const raw = JSON.parse(text) as StoredConfig & LegacyConfig
      this.cache = this.normalize(raw)
    } catch (err) {
      // 解析失败：先把坏文件改名留底（config.corrupt-<时间戳>.json），
      // 避免随后的 defaults 落盘把用户配置静默覆盖；重命名失败仅告警，仍回落 defaults。
      const backup = join(dirname(this.file), `${basename(this.file, '.json')}.corrupt-${Date.now()}.json`)
      let backedUp = false
      try {
        renameSync(this.file, backup)
        backedUp = true
        this.existedAtLoad = false
      } catch (renameErr) {
        logger.warn('config.corrupt_backup_failed', {
          file: this.file,
          name: (renameErr as Error)?.name ?? 'Error'
        })
      }
      // 不记录 err.message：V8 的 JSON.parse 错误消息内嵌源码片段，可能带出密钥
      logger.error('config.parse_failed', {
        file: this.file,
        backup: backedUp ? backup : undefined,
        name: (err as Error)?.name ?? 'Error',
        position: jsonErrorPosition(err)
      })
      this.cache = this.defaults()
    }
    return this.cache
  }

  private defaults(): StoredConfig {
    // 默认档案固定用 kimi：PRESETS[0] 是 openai-codex（要 OAuth 登录才能用），不适合做开箱默认
    const first = presetById('kimi') ?? PRESETS[0]
    return {
      version: 2,
      lastCwd: '',
      activeProfileId: first.id,
      profiles: [
        {
          id: first.id,
          label: first.label,
          protocol: first.protocol,
          baseUrl: first.baseUrl,
          models: []
        }
      ],
      // 模型不预置：由用户在启动后从 /models 候选里选
      model: '',
      temperature: 0.2,
      // 0 = 自动跟随模型自身的输出上限（见 shared/model-catalog）
      maxTokens: 0,
      shell: 'auto',
      // GLM-5.x 的服务端默认是 max，这里取 high 更省时延，用户可在「运行」里改
      thinking: 'high',
      autoCompact: true,
      mcpSampling: 'ask',
      previewAutoOpen: 'prompt',
      sensitiveFiles: 'block'
    }
  }

  /** v1（openai / anthropic 两个协议槽位）→ v2（按提供商建档）。 */
  private migrateLegacy(raw: LegacyConfig): StoredProfile[] {
    const profiles: StoredProfile[] = []
    const legacy = raw.providers
    const wanted: Array<'openai' | 'anthropic'> = ['openai', 'anthropic']
    const legacyBase: Record<'openai' | 'anthropic', string> = {
      openai: 'https://api.openai.com/v1',
      anthropic: 'https://api.anthropic.com'
    }

    for (const protocol of wanted) {
      const entry = legacy?.[protocol]
      // 没有 Key 的槽位没有保留价值；有 Key 的按自定义档案保下来，不丢凭据
      if (!entry?.apiKey) continue
      profiles.push({
        id: protocol,
        label: presetById(protocol)?.label ?? (protocol === 'anthropic' ? 'Anthropic Claude' : 'OpenAI'),
        protocol,
        baseUrl: entry.baseUrl || legacyBase[protocol],
        apiKey: entry.apiKey,
        keyProtected: entry.keyProtected,
        models: []
      })
    }

    if (!profiles.length) {
      const first = presetById('kimi') ?? PRESETS[0]
      profiles.push({
        id: first.id,
        label: first.label,
        protocol: first.protocol,
        baseUrl: first.baseUrl,
        models: []
      })
    }
    return profiles
  }

  private normalize(raw: StoredConfig & LegacyConfig): StoredConfig {
    const d = this.defaults()
    const isV2 = raw.version === 2 && Array.isArray(raw.profiles) && raw.profiles.length > 0
    const profiles: StoredProfile[] = isV2
      ? (raw.profiles as StoredProfile[]).map((p) => ({
          id: String(p.id || 'custom'),
          label: String(p.label || presetById(p.id)?.label || p.id || '自定义'),
          protocol: PROTOCOLS.includes(p.protocol) ? p.protocol : 'openai',
          baseUrl: String(p.baseUrl || ''),
          apiKey: p.apiKey,
          keyProtected: p.keyProtected,
          oauth: p.oauth,
          models: Array.isArray(p.models) ? p.models.slice(0, 500) : [],
          modelsFetchedAt: typeof p.modelsFetchedAt === 'number' ? p.modelsFetchedAt : undefined
        }))
      : this.migrateLegacy(raw)

    const activeId =
      isV2 && raw.activeProfileId && profiles.some((p) => p.id === raw.activeProfileId)
        ? raw.activeProfileId
        : profiles[0].id

    const shell: ShellKind = (['auto', 'powershell', 'cmd', 'bash'] as ShellKind[]).includes(raw.shell as ShellKind)
      ? (raw.shell as ShellKind)
      : 'auto'

    const active = profiles.find((p) => p.id === activeId) ?? profiles[0]

    return {
      version: 2,
      lastCwd:
        typeof raw.lastCwd === 'string' && raw.lastCwd
          ? raw.lastCwd
          : typeof raw.workspace === 'string'
            ? raw.workspace
            : d.lastCwd,
      activeProfileId: active.id,
      profiles,
      model: typeof raw.model === 'string' && raw.model ? raw.model : (active.models?.[0]?.id ?? d.model),
      temperature: clamp(Number(raw.temperature ?? d.temperature), 0, 2),
      maxTokens: Math.round(clamp(Number(raw.maxTokens ?? d.maxTokens), 0, 200000)),
      shell,
      thinking: (['low', 'high', 'max'] as ThinkingEffort[]).includes(raw.thinking as ThinkingEffort)
        ? (raw.thinking as ThinkingEffort)
        : d.thinking,
      autoCompact: raw.autoCompact !== false,
      mcpSampling:
        raw.mcpSampling === 'always' || raw.mcpSampling === 'never' || raw.mcpSampling === 'ask'
          ? raw.mcpSampling
          : d.mcpSampling,
      sensitiveFiles: raw.sensitiveFiles === 'allow' ? 'allow' : 'block',
      previewAutoOpen:
        raw.previewAutoOpen === 'off' || raw.previewAutoOpen === 'auto' || raw.previewAutoOpen === 'prompt'
          ? raw.previewAutoOpen
          : d.previewAutoOpen,
      lastSessionId: typeof raw.lastSessionId === 'string' ? raw.lastSessionId : undefined,
      window: raw.window
    }
  }

  /**
   * 写路径专用读：先丢缓存再从磁盘读。
   * 另一进程（CLI↔桌面）刚写入的配置（如轮换后的 refreshToken）不至于被本进程的旧缓存整写覆盖。
   */
  loadFresh(): StoredConfig {
    this.cache = null
    this.readFailed = false
    return this.load()
  }

  /**
   * 读-改-写互斥入口：所有落盘修改都经由本方法，在文件锁内完成
   * 「loadFresh 读最新 → fn 就地修改 → 持久化」，
   * 避免锁外读-改-写与另一进程（桌面/CLI）刚写入的变更交错互相覆盖。
   * 写路径统一走 mutate（不再提供整写入口 save()，避免绕过锁内读改写）。
   * fn 抛出的业务校验错误原样上抛；持久化阶段的失败统一按「配置保存失败」处理。
   */
  private mutate(fn: (cfg: StoredConfig) => void): StoredConfig {
    let persisted = false
    try {
      return withFileLock(`${this.file}.lock`, (): StoredConfig => {
        const cfg = this.loadFresh()
        // 读失败时内存里是默认值：继续写会把用户的档案/Key 整份覆盖，直接拒绝
        if (this.readFailed) throw new Error('配置文件读取失败，已跳过本次保存以免覆盖原文件')
        fn(cfg)
        persisted = true
        mkdirSync(dirname(this.file), { recursive: true })
        atomicWriteFile(this.file, JSON.stringify(cfg, null, 2))
        this.existedAtLoad = true
        return cfg
      })
    } catch (err) {
      // 无论 fn 半途失败还是写盘失败，cfg 都可能已被就地改了一半：
      // 丢缓存让下次读盘重来，别把半成品留在内存里持续与磁盘不一致
      this.cache = null
      if (persisted) {
        logger.error('config.write_failed', err)
        throw new Error('配置保存失败，请检查磁盘权限')
      }
      throw err
    }
  }

  activeProfile(): StoredProfile {
    const cfg = this.load()
    return cfg.profiles.find((p) => p.id === cfg.activeProfileId) ?? cfg.profiles[0]
  }

  profileById(id: string): StoredProfile | undefined {
    return this.load().profiles.find((p) => p.id === id)
  }

  patch(p: ConfigPatch): StoredConfig {
    const cfg = this.mutate((cfg) => {
      if (p.temperature !== undefined) {
        const value = Number(p.temperature)
        if (!Number.isFinite(value)) throw new Error('Temperature 必须是有限数值')
        cfg.temperature = clamp(value, 0, 2)
      }
      if (p.shell && (['auto', 'powershell', 'cmd', 'bash'] as ShellKind[]).includes(p.shell)) cfg.shell = p.shell
      if (p.thinking && (['low', 'high', 'max'] as ThinkingEffort[]).includes(p.thinking)) cfg.thinking = p.thinking
      if (typeof p.autoCompact === 'boolean') cfg.autoCompact = p.autoCompact
      if (p.mcpSampling === 'ask' || p.mcpSampling === 'always' || p.mcpSampling === 'never') {
        cfg.mcpSampling = p.mcpSampling
      }
      if (p.sensitiveFiles === 'block' || p.sensitiveFiles === 'allow') cfg.sensitiveFiles = p.sensitiveFiles
      if (p.previewAutoOpen === 'off' || p.previewAutoOpen === 'prompt' || p.previewAutoOpen === 'auto') {
        cfg.previewAutoOpen = p.previewAutoOpen
      }
      if (p.maxTokens !== undefined) {
        const value = Number(p.maxTokens)
        if (!Number.isFinite(value)) throw new Error('输出上限必须是有限数值')
        cfg.maxTokens = Math.round(clamp(value, 0, 200000))
      }

      if (Array.isArray(p.profiles)) {
        for (const patch of p.profiles) this.applyProfilePatch(cfg, patch)
      }

      if (typeof p.activeProfileId === 'string' && cfg.profiles.some((x) => x.id === p.activeProfileId)) {
        // 切换厂商时若没有显式给模型，旧模型名大概率不属于新厂商，清掉让用户重选
        if (cfg.activeProfileId !== p.activeProfileId && p.model === undefined) {
          const next = cfg.profiles.find((x) => x.id === p.activeProfileId)
          cfg.model = next?.models?.[0]?.id ?? ''
        }
        cfg.activeProfileId = p.activeProfileId
      }
      if (typeof p.model === 'string' && p.model.trim()) cfg.model = p.model.trim()

      if (!cfg.profiles.length) cfg.profiles = this.defaults().profiles
      if (!cfg.profiles.some((x) => x.id === cfg.activeProfileId)) cfg.activeProfileId = cfg.profiles[0].id
    })

    logger.info('config.updated', {
      active: cfg.activeProfileId,
      model: cfg.model,
      shell: cfg.shell,
      profiles: cfg.profiles.length
    })
    return cfg
  }

  /** 记住最近用过的目录，下次选目录时从这里开始 */
  setLastCwd(dir: string): void {
    if (!dir || this.load().lastCwd === dir) return
    this.mutate((cfg) => {
      cfg.lastCwd = dir
    })
  }

  /**
   * 端点是否可视为同一服务：两边都能解析成 URL 时比较 origin；
   * 空串/不可解析的 baseUrl 退化为字符串相等，不再误判成「端点变化」，
   * 避免对未填 baseUrl 的档案做无关 patch 时把 Key/OAuth 凭据清掉。
   */
  private sameOrigin(a: string, b: string): boolean {
    let ua: URL | null = null
    let ub: URL | null = null
    try {
      ua = new URL(a)
    } catch {
      /* a 不可解析 */
    }
    try {
      ub = new URL(b)
    } catch {
      /* b 不可解析 */
    }
    if (ua && ub) return ua.origin === ub.origin
    return a === b
  }

  private applyProfilePatch(cfg: StoredConfig, patch: ProfilePatch): void {
    const id = String(patch.id || '').trim()
    if (!id) return
    const preset = presetById(id)
    let profile = cfg.profiles.find((x) => x.id === id)

    if (!profile) {
      profile = {
        id,
        label: preset?.label ?? id,
        protocol: preset?.protocol ?? 'openai',
        baseUrl: preset?.baseUrl ?? '',
        models: []
      }
      cfg.profiles.push(profile)
    }

    if (typeof patch.label === 'string' && patch.label.trim()) profile.label = patch.label.trim()
    const previousProtocol = profile.protocol
    const previousBaseUrl = profile.baseUrl
    if (patch.protocol && PROTOCOLS.includes(patch.protocol)) profile.protocol = patch.protocol
    if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim()) {
      profile.baseUrl = patch.baseUrl.trim().replace(/\/+$/, '')
    }
    // 凭据绑定到协议和 origin：改到另一个服务时必须重新输入，不能把旧 Key/OAuth 带过去。
    const endpointChanged =
      profile.protocol !== previousProtocol || !this.sameOrigin(profile.baseUrl, previousBaseUrl)
    if (endpointChanged) {
      delete profile.apiKey
      delete profile.keyProtected
      delete profile.oauth
      // 旧端点的模型目录与参数不能继续展示成新端点的能力。
      profile.models = []
      delete profile.modelsFetchedAt
    }

    if (Array.isArray(patch.models)) {
      profile.models = patch.models.slice(0, 500)
      profile.modelsFetchedAt = patch.modelsFetchedAt ?? Date.now()
    }

    if (patch.clearKey) {
      delete profile.apiKey
      delete profile.keyProtected
    } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
      profile.apiKey = this.box.encrypt(patch.apiKey.trim())
      profile.keyProtected = this.box.available
    }
  }

  /** 取明文 key：优先该档案本地存储，其次对应协议的环境变量。仅主进程可见。 */
  apiKeyFor(profileId: string): { key: string; source: 'stored' | 'env' | 'none' } {
    const profile = this.profileById(profileId) ?? this.activeProfile()
    if (profile?.apiKey) {
      let key = ''
      let decryptThrew = false
      try {
        key = this.box.decrypt(profile.apiKey)
      } catch {
        // 解密异常可能是瞬时故障（keyring 暂锁 / 启动早期 safeStorage 未就绪），
        // 不能据此判定密钥损坏；下方只告警保留密文。
        decryptThrew = true
      }
      if (key) {
        return { key, source: 'stored' }
      }
      const targetId = profile.id
      if (profile.apiKey.startsWith('enc:') && !this.box.available) {
        // 终端版（fallbackSecretBox）读桌面版 safeStorage 密文：解不开但密文完好，桌面端仍可用。
        // 绝不删除、不落盘（否则会把桌面版的 Key 永久清掉），只告警一次并回落环境变量。
        if (!this.encKeyWarned.has(targetId)) {
          this.encKeyWarned.add(targetId)
          logger.warn('config.key_enc_unreadable', {
            profileId: targetId,
            reason: '终端版无法解密桌面版 safeStorage 密文（enc:），已回落环境变量；密文保留，桌面端不受影响'
          })
        }
      } else if (decryptThrew) {
        // 解密异常不等于密钥损坏：keyring 暂锁、启动早期 safeStorage 未就绪、
        // 系统凭据服务暂时不可用都会抛异常，此时清除密文会让用户的 Key 永久丢失。
        // 一律保留密文（用户重填时自然覆盖），只按「每个档案一次」告警，避免刷日志。
        if (!this.encKeyWarned.has(targetId)) {
          this.encKeyWarned.add(targetId)
          logger.warn('config.key_decrypt_failed', {
            profileId: targetId,
            reason: 'apiKey 解密异常，已保留密文并回落环境变量；若持续不可用请在设置里重新填写 Key'
          })
        }
      }
      // 其余情况（解密返回空串且非桌面密文）：不改档案，直接回落环境变量
    }
    const env = process.env[ENV_KEY[profile?.protocol ?? 'openai']]
    if (env) return { key: env, source: 'env' }
    return { key: '', source: 'none' }
  }

  saveModels(profileId: string, models: ModelOption[]): void {
    this.mutate((cfg) => {
      const profile = cfg.profiles.find((x) => x.id === profileId)
      if (!profile) return
      profile.models = models.slice(0, 500)
      profile.modelsFetchedAt = Date.now()
    })
  }

  /** 存 OAuth 凭据（整体加密成一个 JSON 串；access/refresh token 都不出主进程明文） */
  setOAuth(profileId: string, tokens: { accessToken: string; refreshToken: string; expiresAt?: number; account?: string }): void {
    this.mutate((cfg) => {
      const profile = cfg.profiles.find((x) => x.id === profileId)
      if (!profile) throw new Error(`档案不存在：${profileId}`)
      profile.oauth = this.box.encrypt(JSON.stringify(tokens))
    })
  }

  clearOAuth(profileId: string): void {
    this.mutate((cfg) => {
      const profile = cfg.profiles.find((x) => x.id === profileId)
      if (!profile) return
      delete profile.oauth
    })
  }

  /** 取解密后的 OAuth 凭据；损坏 / 解不开时返回 null（不抛，让上层回落重新登录） */
  oauthFor(profileId: string): { accessToken: string; refreshToken: string; expiresAt?: number; account?: string } | null {
    const profile = this.profileById(profileId)
    if (!profile?.oauth) return null
    try {
      const raw = this.box.decrypt(profile.oauth)
      const parsed = JSON.parse(raw) as { accessToken?: string; refreshToken?: string; expiresAt?: number; account?: string }
      if (!parsed.refreshToken) return null
      return {
        accessToken: parsed.accessToken ?? '',
        refreshToken: parsed.refreshToken,
        expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : undefined,
        account: parsed.account
      }
    } catch (err) {
      // 不记录 err.message：JSON.parse / 解密错误消息可能内嵌 token 片段
      logger.warn('config.oauth_unreadable', { profileId, name: (err as Error)?.name ?? 'Error' })
      return null
    }
  }

  setLastSession(id: string | undefined): void {
    if (this.load().lastSessionId === id) return
    this.mutate((cfg) => {
      cfg.lastSessionId = id
    })
  }

  setWindowState(w: StoredConfig['window']): void {
    this.mutate((cfg) => {
      cfg.window = w
    })
  }

  toPublic(): PublicConfig {
    const cfg = this.load()
    return {
      lastCwd: cfg.lastCwd,
      activeProfileId: cfg.activeProfileId,
      profiles: cfg.profiles.map((p): PublicProfile => {
        const k = this.apiKeyFor(p.id)
        const oauth = this.oauthFor(p.id)
        return {
          id: p.id,
          label: p.label,
          protocol: p.protocol,
          baseUrl: p.baseUrl,
          hasKey: k.source !== 'none',
          keyProtected: Boolean(p.keyProtected),
          oauth: oauth ? { connected: true, account: oauth.account } : undefined,
          models: p.models ?? [],
          modelsFetchedAt: p.modelsFetchedAt
        }
      }),
      model: cfg.model,
      temperature: cfg.temperature,
      maxTokens: cfg.maxTokens,
      shell: cfg.shell,
      thinking: cfg.thinking,
      autoCompact: cfg.autoCompact !== false,
      mcpSampling: cfg.mcpSampling ?? 'ask',
      previewAutoOpen: cfg.previewAutoOpen ?? 'prompt',
      sensitiveFiles: cfg.sensitiveFiles ?? 'block',
      lastSessionId: cfg.lastSessionId
    }
  }
}
