import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { terminalSafe } from './format'

/**
 * 提示模板（pi prompt templates 的最小移植）：
 * ~/.metis/prompts/*.md 和 <cwd>/.metis/prompts/*.md 直接变成斜杠命令。
 * 模板只生成用户消息，不执行代码；项目模板覆盖同名用户模板。
 */

export interface PromptTemplate {
  /** 不含前导斜杠，小写 */
  name: string
  description: string
  argumentHint?: string
  content: string
  filePath: string
  scope: 'user' | 'project'
}

export interface LoadPromptTemplatesOptions {
  /** 用户数据目录，读取 prompts/ */
  userDir: string
  /** 当前会话工作目录，读取 .metis/prompts/；为空表示目录尚未确定，只加载用户模板 */
  projectDir?: string
}

export interface LoadPromptTemplatesResult {
  templates: PromptTemplate[]
  warnings: string[]
}

const MAX_TEMPLATE_BYTES = 64 * 1024
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/

/** 解析命令参数，保留引号语义；与 pi 的 parseCommandArgs 行为一致。 */
export function parseCommandArgs(argsString: string): string[] {
  const args: string[] = []
  let current = ''
  let hasToken = false
  let inQuote: string | null = null
  let quoteStart = 0

  for (let i = 0; i < argsString.length; i++) {
    const char = argsString[i]

    if (inQuote) {
      if (char === '\\' && argsString[i + 1] === inQuote) {
        current += inQuote
        i++
      } else if (char === inQuote) {
        inQuote = null
      } else {
        current += char
      }
    } else if ((char === '"' || char === "'") && !hasToken) {
      inQuote = char
      quoteStart = i
      hasToken = true
    } else if (/\s/.test(char)) {
      if (hasToken) {
        args.push(current)
        current = ''
        hasToken = false
      }
    } else {
      current += char
      hasToken = true
    }

    if (inQuote && i === argsString.length - 1) {
      // 未闭合引号按普通文本重新解析，避免默默吞掉用户输入。
      inQuote = null
      current = argsString[quoteStart]
      i = quoteStart
    }
  }

  if (hasToken) args.push(current)
  return args
}

/**
 * 模板变量替换：
 * $1/$2、$@、$ARGUMENTS、${1:-default}、${@:-default}、
 * ${@:N}、${@:N:L}。只替换模板本身，不递归替换参数内容。
 */
export function substituteArgs(content: string, args: string[]): string {
  const allArgs = args.join(' ')
  return content.replace(
    /\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
    (_match, defaultTarget: string, defaultValue: string, sliceStart: string, sliceLength: string, simple: string) => {
      if (defaultTarget) {
        const value =
          defaultTarget === '@' || defaultTarget === 'ARGUMENTS'
            ? allArgs
            : args[parseInt(defaultTarget, 10) - 1]
        return value || defaultValue
      }
      if (sliceStart) {
        let start = parseInt(sliceStart, 10) - 1
        if (start < 0) start = 0
        return sliceLength
          ? args.slice(start, start + parseInt(sliceLength, 10)).join(' ')
          : args.slice(start).join(' ')
      }
      if (simple === 'ARGUMENTS' || simple === '@') return allArgs
      return args[parseInt(simple, 10) - 1] ?? ''
    }
  )
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/** 模板元数据会进入终端渲染：复用终端渲染的同一套清洗（含 C1 与双向控制符），再折叠成单行。 */
function safeText(value: string): string {
  return unquote(terminalSafe(value))
    .replace(/\s+/g, ' ')
    .trim()
}

function parseTemplate(filePath: string, scope: 'user' | 'project'): PromptTemplate | string {
  if (statSync(filePath).size > MAX_TEMPLATE_BYTES) {
    return `${filePath} 超过 ${MAX_TEMPLATE_BYTES} 字节，已跳过`
  }
  const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
  const name = basename(filePath).replace(/\.md$/i, '').toLowerCase()
  if (!NAME_RE.test(name)) {
    return `${filePath} 的命令名不合法（只允许小写字母、数字、连字符，1–40 字符）`
  }

  let frontmatter = ''
  let body = raw
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (match) {
    frontmatter = match[1]
    body = match[2]
  }
  body = body.trim()
  if (!body) return `${filePath} 没有正文，已跳过`

  let description = ''
  const descriptionMatch = frontmatter.match(/^description:\s*(.+)$/m)
  if (descriptionMatch) description = safeText(descriptionMatch[1]).slice(0, 160)
  if (!description) {
    const firstLine = body.split('\n').find((line) => line.trim())
    if (firstLine) {
      const oneLine = safeText(firstLine.replace(/^#+\s*/, ''))
      description = oneLine.slice(0, 60) + (oneLine.length > 60 ? '…' : '')
    }
  }

  const hintMatch = frontmatter.match(/^argument-hint:\s*(.+)$/m)
  return {
    name,
    description,
    argumentHint: hintMatch ? safeText(hintMatch[1]) : undefined,
    content: body,
    filePath,
    scope
  }
}

function loadDir(dir: string, scope: 'user' | 'project'): { templates: PromptTemplate[]; warnings: string[] } {
  const templates: PromptTemplate[] = []
  const warnings: string[] = []
  const seenNames = new Set<string>()
  if (!existsSync(dir)) return { templates, warnings }
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    return { templates, warnings: [`无法读取模板目录 ${dir}：${(err as Error).message}`] }
  }
  for (const entry of entries) {
    if (!entry.name.toLowerCase().endsWith('.md')) continue
    const filePath = join(dir, entry.name)
    const isSymlink = entry.isSymbolicLink()
    // 项目目录来自不可信仓库：符号链接可指向 .metis/prompts 之外的任意文件，不跟随。
    // 用户目录是自己维护的（dotfiles 常用符号链接组织模板），仍然跟随。
    if (isSymlink && scope === 'project') continue
    let isFile = entry.isFile()
    if (isSymlink) {
      try {
        isFile = statSync(filePath).isFile()
      } catch {
        continue
      }
    }
    if (!isFile) continue
    try {
      const parsed = parseTemplate(filePath, scope)
      if (typeof parsed === 'string') warnings.push(parsed)
      else if (seenNames.has(parsed.name)) {
        warnings.push(`模板目录 ${dir} 内有多个命令名 ${parsed.name}，保留先发现的一个`)
      } else {
        seenNames.add(parsed.name)
        templates.push(parsed)
      }
    } catch (err) {
      warnings.push(`读取模板失败 ${filePath}：${(err as Error).message}`)
    }
  }
  return { templates, warnings }
}

/** 用户模板先加载，项目模板后加载并覆盖同名命令。 */
export function loadPromptTemplates(options: LoadPromptTemplatesOptions): LoadPromptTemplatesResult {
  const merged = new Map<string, PromptTemplate>()
  const warnings: string[] = []
  for (const scope of ['user', 'project'] as const) {
    if (scope === 'project' && !options.projectDir) continue
    const dir = scope === 'user' ? join(options.userDir, 'prompts') : join(options.projectDir!, '.metis', 'prompts')
    const result = loadDir(dir, scope)
    warnings.push(...result.warnings)
    for (const template of result.templates) merged.set(template.name, template)
  }
  return { templates: [...merged.values()].sort((a, b) => a.name.localeCompare(b.name)), warnings }
}

export function templateCommandName(template: PromptTemplate): string {
  return `/${template.name}`
}

export function templateUsage(template: PromptTemplate): string {
  return `${templateCommandName(template)}${template.argumentHint ? ` ${template.argumentHint}` : ''}`
}

/** 匹配 `/name args` 并展开；不是模板命令时原样返回。 */
export function expandPromptTemplate(text: string, templates: PromptTemplate[]): string {
  if (!text.startsWith('/')) return text
  const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/)
  if (!match) return text
  const template = templates.find((item) => item.name === match[1].toLowerCase())
  if (!template) return text
  return substituteArgs(template.content, parseCommandArgs(match[2] ?? ''))
}
