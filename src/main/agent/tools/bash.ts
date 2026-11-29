import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ShellKind } from '@shared/types'
import type { AgentTool, ToolResult } from './types'
import { addAllowlistEntry, approvalDecision, readAllowlist, scanCommand } from './command-guard'
import { askTool } from './ask'
import { asOptionalNumber, asString, ToolError } from './util'

const MAX_OUTPUT_BYTES = 200_000
/** 完整输出落盘上限；模型看到截断文本，UI / 脚本可取回完整内容。 */
const FULL_OUTPUT_BYTES = 5_000_000
const DEFAULT_TIMEOUT_SEC = 120
const MAX_TIMEOUT_SEC = 600
/** 危险命令确认卡的三个选项；答案按选项下标判定，文本只给模型看 */
const ALLOW_ONCE = '允许执行'
const ALLOW_REMEMBER = '允许并记住'
const DENY = '拒绝'
/** 提问卡片能完整展示的命令长度上限：截断后的命令里可能正藏着危险的那一段，不给一键批准 */
const MAX_APPROVAL_CHARS = 2000

/** fullOutput 临时日志登记表：文件在整个进程存活期内供 UI / codemode 读取，进程退出时统一删除 */
const fullOutputFiles = new Set<string>()
let fullOutputCleanupHooked = false
function hookFullOutputCleanup(): void {
  if (fullOutputCleanupHooked) return
  fullOutputCleanupHooked = true
  // exit 钩子里只能用同步 API
  process.once('exit', () => {
    for (const file of fullOutputFiles) {
      try {
        unlinkSync(file)
      } catch {
        /* 已不存在 */
      }
    }
  })
}

interface ShellPlan {
  mode: 'encoded' | 'shell' | 'argv'
  file: string
  args: string[]
  /** shell 模式实际执行的命令串（cmd 模式包一层 chcp 65001；其余为空） */
  command?: string
}

function systemPowerShell(): string | null {
  const root = process.env.SystemRoot || 'C:\\Windows'
  const p = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(p) ? p : null
}

/**
 * Windows 下用 -EncodedCommand 传递脚本，彻底绕开引号转义问题；
 * 同时把控制台输出编码固定为 UTF-8，避免中文乱码。
 */
function planFor(kind: ShellKind, command: string): ShellPlan {
  const isWin = process.platform === 'win32'
  const resolved: Exclude<ShellKind, 'auto'> =
    kind === 'auto' ? (isWin ? (systemPowerShell() ? 'powershell' : 'cmd') : 'bash') : kind

  if (resolved === 'powershell') {
    if (!isWin) throw new ToolError('当前系统不支持 powershell，请把 shell 配置改为 bash')
    const exe = systemPowerShell() ?? 'powershell.exe'
    const preamble = [
      "$ErrorActionPreference='Continue'",
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
      '$OutputEncoding=[System.Text.Encoding]::UTF8',
      // PS 5.1 的 Set-Content/Out-File 默认 ANSI（中文系统是 GBK）：模型写含中文的文件
      // 会整文件乱码。会话级默认改 utf8，写出的文件 node 读回来才是有效文本。
      "$PSDefaultParameterValues['Out-File:Encoding']='utf8'",
      "$PSDefaultParameterValues['Set-Content:Encoding']='utf8'",
      "$PSDefaultParameterValues['Add-Content:Encoding']='utf8'"
    ].join('\n')
    const script = `${preamble}\n${command}\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE } else { exit 0 }`
    return {
      mode: 'encoded',
      file: exe,
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]
    }
  }

  if (resolved === 'cmd') {
    if (!isWin) throw new ToolError('cmd 仅在 Windows 可用')
    // cmd.exe 默认按 OEM 代码页（中文系统是 GBK）输出，中文会乱码：把命令包一层
    // `chcp 65001>nul&`，先把当前 cmd 会话切到 UTF-8 再跑原命令（>nul 吞掉切换提示）。
    // spawn 的 shell 模式最终拼成 `cmd.exe /d /s /c "<整串>"`，/s 规则剥掉的是最外层引号，
    // 原命令自身的引号语义不受影响。这里用单 & 而不是 &&：个别环境（受限控制台 / 重定向）
    // 里 chcp 会返回非 0，`&&` 短路会让原命令根本没跑却报 exit 1，模型误以为命令本身失败而反复重试；
    // 单 & 顺序执行，退出码归属最后一条命令，仍是原命令自己的退出码。
    return { mode: 'shell', file: 'cmd.exe', args: [], command: `chcp 65001>nul&${command}` }
  }

  // bash 必须直接走 argv；Windows 的通用 shell 路径会按 cmd.exe 规则拼 /d /s /c。
  return { mode: 'argv', file: isWin ? 'bash.exe' : '/bin/bash', args: ['-c', command] }
}

/**
 * 传给子进程的环境变量：剔除名字里带密钥特征的变量（API key、token 等），
 * 避免 `env` / `printenv` 之类命令把凭据原样暴露给模型。
 */
function shellEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(k)) continue
    out[k] = v
  }
  return out
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
      killer.once('error', () => {
        try {
          child.kill()
        } catch {
          /* 已退出 */
        }
      })
    } catch {
      child.kill()
    }
  } else {
    try {
      // POSIX 子进程以独立进程组启动；负 PID 才会连同 shell 的后台子进程一起终止。
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        /* 已退出 */
      }
    }
  }
}

export const bashTool: AgentTool = {
  spec: {
    name: 'bash',
    description:
      '在工作目录中执行 shell 命令，返回 stdout / stderr 与退出码。' +
      '用于列目录、搜索、运行测试与构建等——不需要为文件系统操作单独找工具。' +
      '注意：命令无交互式终端，不要运行需要用户输入的命令。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的完整命令' },
        timeout: { type: 'number', description: `超时秒数，默认 ${DEFAULT_TIMEOUT_SEC}，最大 ${MAX_TIMEOUT_SEC}` }
      },
      required: ['command'],
      additionalProperties: false
    }
  },

  async run(input, ctx): Promise<ToolResult> {
    const command = asString(input, 'command', { required: true })
    const timeoutSec = Math.min(MAX_TIMEOUT_SEC, Math.max(1, Math.floor(asOptionalNumber(input, 'timeout') ?? DEFAULT_TIMEOUT_SEC)))
    if (ctx.signal.aborted) return { content: '已中止', isError: true }

    // 前置静态筛查（判定与强制分离）：危险模式按项目审批模式决定「直接运行 / 先问用户」
    const scan = scanCommand(command)
    const mode = ctx.approvalMode ?? 'manual'
    // 「记住」对应的是触发危险的那一段：整条命令的首 token 可能是无害的前缀（ls && git push -f）
    const head = scan.dangerousHead ?? scan.firstTokens.find((t) => t) ?? ''
    const remembered = !scan.opaque && Boolean(head) && readAllowlist(ctx.workspace).has(head)
    if (approvalDecision(mode, scan, remembered) === 'ask') {
      if (command.length > MAX_APPROVAL_CHARS) {
        return {
          content:
            `Error: 命令命中危险模式（${scan.dangerous}）且过长（${command.length} 字符，上限 ${MAX_APPROVAL_CHARS}），` +
            '无法完整展示给用户确认，已拒绝执行。请拆成更短的命令。',
          isError: true
        }
      }
      // manual 才提供「记住」；auto 已经是自动放行非红线命令，无需记忆。
      // 不可拆解的命令无法部分信任，记住也没有可匹配的首 token。
      const canRemember = mode === 'manual' && !scan.opaque
      const options = canRemember ? [ALLOW_ONCE, ALLOW_REMEMBER, DENY] : [ALLOW_ONCE, DENY]
      const answer = await askTool.run(
        {
          question:
            `命令命中危险模式（${scan.dangerous}）：\n${command}\n\n` +
            (scan.opaque ? '命令含重定向/替换等结构，无法部分信任，只能整条确认。\n' : '') +
            '允许执行吗？',
          options
        },
        ctx
      )
      const picked = answer.structured as { choice?: number } | undefined
      const label = typeof picked?.choice === 'number' ? options[picked.choice] : undefined
      if (label !== ALLOW_ONCE && label !== ALLOW_REMEMBER) {
        return { content: `用户拒绝了这条命令，未执行：${command}`, isError: true }
      }
      if (label === ALLOW_REMEMBER && head) addAllowlistEntry(ctx.workspace, head)
    }

    const plan = planFor(ctx.shell, command)
    const started = Date.now()

    return await new Promise<ToolResult>((resolve) => {
      let child: ChildProcess
      try {
        const detached = process.platform !== 'win32'
        child =
          plan.mode === 'encoded' || plan.mode === 'argv'
            ? spawn(plan.file, plan.args, { cwd: ctx.workspace, windowsHide: true, env: shellEnv(), detached })
            : spawn(plan.command ?? command, { cwd: ctx.workspace, shell: plan.file, windowsHide: true, env: shellEnv() })
      } catch (err) {
        resolve({ content: `Error: 无法启动 shell：${(err as Error).message}`, isError: true })
        return
      }

      const chunks: Buffer[] = []
      const fullChunks: Buffer[] = []
      let bytes = 0
      let fullBytes = 0
      let truncated = false
      let timedOut = false
      let settled = false
      let lastProgressAt = 0

      const append = (b: Buffer): void => {
        if (fullBytes < FULL_OUTPUT_BYTES) {
          const room = FULL_OUTPUT_BYTES - fullBytes
          const kept = b.subarray(0, room)
          fullChunks.push(kept)
          fullBytes += kept.length
        }
        if (bytes + b.length > MAX_OUTPUT_BYTES) {
          const room = MAX_OUTPUT_BYTES - bytes
          if (room > 0) chunks.push(b.subarray(0, room))
          bytes = MAX_OUTPUT_BYTES
          truncated = true
          return
        }
        chunks.push(b)
        bytes += b.length
      }

      // 长命令每 800ms 上报最后一行，既能让界面“活起来”，又不会刷爆事件流。
      const reportProgress = (b: Buffer): void => {
        if (settled || !ctx.progress) return
        const lines = b
          .toString('utf8')
          .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          // PowerShell 的非交互输出会带 CLIXML 包装，不能当命令进度展示。
          .filter((line) => Boolean(line) && !/^(#< CLIXML|<Objs|<S S=|<\/Objs>)/.test(line))
        const text = lines[lines.length - 1]?.slice(0, 160)
        if (!text) return
        const now = Date.now()
        if (now - lastProgressAt < 800) return
        lastProgressAt = now
        ctx.progress(text)
      }

      child.stdout?.on('data', (b: Buffer) => {
        append(b)
        reportProgress(b)
      })
      child.stderr?.on('data', (b: Buffer) => {
        append(b)
        reportProgress(b)
      })

      const timer = setTimeout(() => {
        timedOut = true
        killTree(child)
      }, timeoutSec * 1000)

      const onAbort = (): void => killTree(child)
      ctx.signal.addEventListener('abort', onAbort, { once: true })

      const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ctx.signal.removeEventListener('abort', onAbort)

        const durationMs = Date.now() - started
        const output = Buffer.concat(chunks).toString('utf8').trimEnd()
        const aborted = ctx.signal.aborted

        if (spawnError) {
          resolve({ content: `Error: 命令执行失败：${spawnError.message}`, isError: true })
          return
        }

        const footerParts = [`exit ${code ?? 'killed'}`]
        if (signal) footerParts.push(`signal ${signal}`)
        if (timedOut) footerParts.push(`超时 ${timeoutSec}s 已终止`)
        if (aborted) footerParts.push('用户中止')
        if (truncated) footerParts.push(`输出已截断（上限 ${MAX_OUTPUT_BYTES / 1000}KB）`)
        footerParts.push(`${(durationMs / 1000).toFixed(1)}s`)

        const body = output || '(no output)'
        const isError = aborted || timedOut || (code !== null && code !== 0)
        // 模型只看到 200KB 截断文本；更长的完整输出写到临时文件，供 UI / codemode 读取。
        let fullOutputPath: string | undefined
        if (fullBytes > MAX_OUTPUT_BYTES) {
          // tmpdir 是共享目录：固定名可被预测/抢占，文件名带 randomBytes 随机后缀
          const file = join(tmpdir(), `metis-bash-${Date.now()}-${process.pid}-${randomBytes(6).toString('hex')}.log`)
          try {
            writeFileSync(file, Buffer.concat(fullChunks))
            fullOutputPath = file
            fullOutputFiles.add(file)
            hookFullOutputCleanup()
            footerParts.push(`完整输出：${file}`)
          } catch {
            fullOutputPath = undefined
            // 失败也清理：写失败可能留下部分内容的残留文件
            try {
              unlinkSync(file)
            } catch {
              /* 文件不存在 */
            }
          }
        }
        ctx.log('tool.bash', { cmd: command.slice(0, 200), code, durationMs, truncated, timedOut, aborted })

        resolve({
          content: `${body}\n\n[${footerParts.join(' · ')}]`,
          isError,
          meta: { kind: 'bash', exitCode: code, durationMs, truncated, timedOut },
          structured: {
            output,
            truncated,
            fullOutputPath,
            exitCode: code,
            durationMs,
            timedOut,
            aborted
          }
        })
      }

      child.on('error', (err) => finish(null, null, err))
      child.on('close', (code, signal) => finish(code, signal))
    })
  }
}
