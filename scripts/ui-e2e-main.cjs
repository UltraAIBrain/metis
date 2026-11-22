#!/usr/bin/env node
/**
 * 真实 UI 端到端：起**真应用**（真主进程 + 真 IPC + 真会话落盘），配一个假模型服务，
 * 然后用真实的 DOM 点击/输入走一遍核心流程，断言界面上看到的东西。
 *
 *   npm run build && npx electron scripts/ui-e2e-main.cjs
 *
 * 跟 smoke.ts 的分工：
 *   - smoke.ts 直接调 AgentRunner / store 等模块，证明「逻辑对」；
 *   - electron-smoke 桩掉 IPC，证明「渲染层能挂载、事件能驱动」；
 *   - 这个脚本不桩任何东西，证明「人点下去真的能用」。
 *
 * 覆盖：起始页 → 草稿不写侧栏 → 发送 → 流式文本 → 工具卡片 → 落盘 →
 *       运行中排队（steering）→ 失败块 → 重试这一步 → 上下文压缩。
 */
// 本机 shell 可能带 ELECTRON_RUN_AS_NODE（Electron 以纯 Node 启动，app 为 undefined）。
// 检测到就剥掉该变量重新拉起自己，保证真正以 Electron 运行。
if (process.env.ELECTRON_RUN_AS_NODE) {
  const { spawn } = require('node:child_process')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(process.execPath, [__filename], { env, stdio: 'inherit' })
  child.on('exit', (code) => process.exit(code ?? 1))
  return
}

const { app, BrowserWindow, ipcMain } = require('electron')
const http = require('node:http')
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const J = (v) => JSON.stringify(v)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let passed = 0

function check(ok, label, detail) {
  if (!ok) throw new Error(`✗ ${label}${detail ? ` · ${detail}` : ''}`)
  passed++
  console.log(`  ✓ ${label}`)
}

/* ------------------------------------------------------------------ */
/* 假模型服务                                                          */
/* ------------------------------------------------------------------ */

const sse = (res, chunks) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function startMock() {
  let failedOnce = false
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(404).end('{}')
      return
    }
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}')
      const msgs = parsed.messages || []
      const sys = msgs.filter((m) => m.role === 'system').map((m) => JSON.stringify(m.content)).join(' ')
      const users = msgs.filter((m) => m.role === 'user')
      const lastUser = JSON.stringify(users[users.length - 1]?.content ?? '')
      const toolMsgs = msgs.filter((m) => m.role === 'tool')

      // 上下文压缩：摘要请求
      if (sys.includes('会话压缩器')) {
        sse(res, [
          { choices: [{ index: 0, delta: { content: '任务目标：UI 自检。已完成：写入文件。未完成：无。' } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }
        ])
        return
      }

      // 一次性失败：第一次 400，重试时正常 —— 用来验证错误块与「重试这一步」
      if (lastUser.includes('FAIL-THEN-RETRY') && !failedOnce) {
        failedOnce = true
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'mock upstream refused' } }))
        return
      }

      // 工具往返：第一次发 write，拿到结果后再收尾
      if (lastUser.includes('WRITE-FILE') && toolMsgs.length === 0) {
        sse(res, [
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_ui_write',
                      type: 'function',
                      function: {
                        name: 'write',
                        arguments: JSON.stringify({ path: 'ui-test.txt', content: 'hello from ui e2e\n' })
                      }
                    }
                  ]
                }
              }
            ]
          },
          { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 700, completion_tokens: 20 } }
        ])
        return
      }

      const slow = lastUser.includes('SLOW')
      const reply = () => {
        sse(res, [
          { choices: [{ index: 0, delta: { content: '好的，全部完成。' } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 700, completion_tokens: 18 } }
        ])
      }
      if (slow) setTimeout(reply, 900)
      else reply()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => server.close() }))
  })
}

/* ------------------------------------------------------------------ */
/* 启动真应用                                                          */
/* ------------------------------------------------------------------ */

const home = mkdtempSync(join(tmpdir(), 'metis-ui-'))
process.env.METIS_HOME = home
process.env.PI_DESKTOP_HOME = home // 顺带屏蔽 ~/.pidesktop 的自动迁移
mkdirSync(join(home, 'sessions'), { recursive: true })
const projectDir = join(home, 'project')
mkdirSync(projectDir, { recursive: true })

let win = null
app.on('browser-window-created', (_e, w) => {
  win = w
})

startMock().then((mock) => {
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify(
      {
        version: 2,
        lastCwd: '',
        activeProfileId: 'mock',
        model: 'mock-ui',
        temperature: 0.2,
        maxTokens: 0,
        shell: 'auto',
        thinking: 'low',
        profiles: [
          {
            id: 'mock',
            label: 'Mock',
            protocol: 'openai',
            baseUrl: `http://127.0.0.1:${mock.port}`,
            apiKey: 'plain:ZGVtbw==',
            keyProtected: false,
            // 上下文窗口给 1000，让用量越过 60% 阈值，压缩按钮才会出现
            models: [{ id: 'mock-ui', contextWindow: 1000, maxOutput: 512 }]
          }
        ]
      },
      null,
      2
    )
  )
  // 配置先落盘，主进程的旧目录迁移会因为「目标已有 config」而整段跳过
  require('../out/main/index.js')
})

/* ------------------------------------------------------------------ */
/* 断言                                                               */
/* ------------------------------------------------------------------ */

async function run() {
  const deadline = Date.now() + 20000
  while (!win && Date.now() < deadline) await sleep(50)
  check(Boolean(win), '窗口已创建')

  const ev = (src) => win.webContents.executeJavaScript(src)
  if (win.webContents.isLoading()) {
    await new Promise((r) => win.webContents.once('did-finish-load', r))
  }
  await sleep(400) // 等 React 首帧 + bootstrap

  // 文件对话框是唯一被替换的边界；项目创建、会话落盘和侧栏分组都走真实逻辑。
  ipcMain.removeHandler('dialog:pick-dir')
  ipcMain.handle('dialog:pick-dir', () => projectDir)

  // 注意用 some 而不是 querySelector：同一条消息会渲染成多个节点，
  // 只取第一个的话，"某条助手消息含某文本"会误判
  const has = (sel, text) =>
    ev(`(() => {
      const ns = [...document.querySelectorAll(${J(sel)})]
      return ns.some((n) => n.textContent.includes(${J(text)}))
    })()`)
  const count = (sel) => ev(`document.querySelectorAll(${J(sel)}).length`)
  const click = async (sel) =>
    ev(`(() => {
      const n = document.querySelector(${J(sel)})
      if (!n) throw new Error('missing ' + ${J(sel)})
      n.click()
      return true
    })()`)
  const type = async (sel, value) =>
    ev(`(() => {
      const el = document.querySelector(${J(sel)})
      if (!el) throw new Error('missing ' + ${J(sel)})
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${J(value)})
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
  const wait = async (fn, label, ms = 20000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await fn()) return
      await sleep(60)
    }
    throw new Error(`超时：${label}`)
  }

  /* 1. 起始页 → 新建草稿项目 */
  await wait(() => has('.btn-primary', '新建'), '起始页出现')
  await click('.btn-primary')
  await wait(async () => (await count('.composer textarea')) === 1, '输入区出现')
  await wait(() => has('.project-name', 'project'), '项目出现在侧栏')
  check((await count('.session-row')) === 0, '草稿会话不写入侧栏')

  /* 2. 发送 → 流式 → 工具卡片 → 落盘 */
  await type('.composer textarea', 'WRITE-FILE 帮我写个文件')
  await click('.btn-send')
  await wait(() => has('.msg-user', 'WRITE-FILE'), '用户消息上屏')
  await wait(() => has('.tool-card', 'write'), '工具卡片出现')
  await wait(() => has('.msg-assistant', '全部完成'), '助手回复完成')
  const replyChrome = await ev(`(() => {
    const msgs = [...document.querySelectorAll('.msg-assistant')]
    return {
      heads: msgs.map((m) => m.querySelector('.msg-head')?.textContent ?? ''),
      metas: msgs.map((m) => m.querySelector('.msg-meta')?.textContent ?? '')
    }
  })()`)
  check(
    replyChrome.heads.every((head) => head.includes('Metis') && !head.includes('mock-ui')),
    '助手名称固定为智能体名',
    JSON.stringify(replyChrome.heads)
  )
  check(
    replyChrome.metas.some((meta) => meta.includes('mock-ui') && /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(meta)),
    '回复末尾显示模型与日期时间',
    JSON.stringify(replyChrome.metas)
  )
  check((await count('.session-row')) >= 1, '首个回合后会话出现在侧栏')
  check((await count('.project-sessions .session-row')) === 1, '会话嵌套在项目下')
  const firstMeta = readFileSync(
    join(home, 'sessions', readdirSync(join(home, 'sessions')).find((f) => f.endsWith('.meta.json'))),
    'utf8'
  )
  check(Boolean(JSON.parse(firstMeta).projectId), '会话记录了所属项目')

  const jsonl = readdirSync(join(home, 'sessions')).filter((f) => f.endsWith('.jsonl'))
  check(jsonl.length === 1, '会话 JSONL 已落盘', `${jsonl.length} 个文件`)
  const entries = readFileSync(join(home, 'sessions', jsonl[0]), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  check(entries.some((e) => e.message.role === 'tool'), '工具结果写进了会话文件')

  /* 3. 运行中追加消息 → 排队 chip → 自动注入 */
  await type('.composer textarea', 'SLOW 慢慢来')
  await click('.btn-send')
  await wait(async () => (await count('.msg-assistant.streaming')) === 1, '进入流式状态')
  await type('.composer textarea', '顺便把测试也改了')
  await click('.btn-send')
  await wait(async () => (await count('.queue-chip')) === 1, '排队 chip 出现', 8000)
  await wait(async () => (await count('.queue-chip')) === 0 && (await has('.msg-user', '顺便把测试也改了')), '排队消息被注入')
  check((await count('.msg-user')) === 3, '排队消息成为正式用户消息')

  /* 4. 失败 → 错误块 → 重试这一步 */
  await type('.composer textarea', 'FAIL-THEN-RETRY 试一下')
  await click('.btn-send')
  await wait(() => has('.msg-error', 'mock upstream refused'), '失败块出现')
  check((await count('.retry-btn')) === 1, '失败回复上有「重试这一步」')
  const usersBeforeRetry = await count('.msg-user')
  await click('.retry-btn')
  await wait(async () => (await count('.msg-error')) === 0, '重试后错误块消失')
  await wait(
    async () => (await count('.msg-assistant.streaming')) === 0 && (await has('.msg-assistant', '全部完成')),
    '重试拿到正常回复'
  )
  check((await count('.msg-user')) === usersBeforeRetry, '重试没有新增 user 消息')

  /* 5. 上下文压缩：用量过阈值 → 按钮出现 → 摘要新分支 */
  await wait(() => has('.status-ctx', '%'), '状态栏显示上下文占用')
  await wait(() => has('.statusbar-btn', '压缩上下文'), '压缩按钮按用量阈值出现')
  await wait(
    () => ev("!document.querySelector('.statusbar-btn')?.disabled"),
    '压缩按钮可点击（run 已结束）',
    10000
  )
  await click('.statusbar-btn')
  await wait(() => has('.msg-user', '上下文压缩摘要'), '压缩后切到摘要分支')
  check((await count('.msg-user')) === 1, '压缩后分支只剩摘要根')

  /* 6. 同一项目下创建第二条会话 */
  await click('.project-row .project-icon-btn')
  await wait(async () => (await count('.composer textarea')) === 1 && (await count('.msg-user')) === 0, '项目下新会话草稿')
  await type('.composer textarea', 'SECOND 第二个会话')
  await click('.btn-send')
  await wait(() => has('.msg-user', 'SECOND'), '第二个会话上屏')
  await wait(() => has('.msg-assistant', '全部完成'), '第二个会话完成')
  await wait(async () => (await count('.session-row')) === 2, '同一项目出现两条会话')
  check((await count('.project-row')) === 1, '两条会话共用同一个项目')

  const metas = readdirSync(join(home, 'sessions'))
    .filter((file) => file.endsWith('.meta.json'))
    .map((file) => JSON.parse(readFileSync(join(home, 'sessions', file), 'utf8')))
  check(metas.length === 2 && new Set(metas.map((meta) => meta.projectId)).size === 1, '两条会话属于同一项目')

  /* 7. 右侧面板拖拽线与面板左边框对齐 */
  const panelToggle = await ev(`(() => {
    const btn = document.querySelector('.topbar-right button[aria-label="功能面板"]')
    if (!btn) return null
    const before = btn.getAttribute('aria-pressed')
    // localStorage 可能让面板默认已展开；只在收起时点击，避免把已开面板关掉。
    if (!document.querySelector('.side-panel')) btn.click()
    return { before, hadPanel: Boolean(document.querySelector('.side-panel')) }
  })()`)
  await wait(
    async () => (await count('.side-panel')) === 1,
    `功能面板打开 ${JSON.stringify(panelToggle)}`
  )
  const splitAlign = await ev(`(() => {
    const split = document.querySelector('.pane-split-panel')
    const panel = document.querySelector('.side-panel')
    if (!split || !panel) return null
    const s = split.getBoundingClientRect()
    const p = panel.getBoundingClientRect()
    // .pane-split-panel::after 在 9px 手柄内从 3.5px 起、宽 2px，视觉中心偏移 4.5px
    return { delta: Math.abs(s.left + 4.5 - p.left), splitLeft: s.left, panelLeft: p.left }
  })()`)
  check(
    Boolean(splitAlign && splitAlign.delta <= 0.75),
    '右侧面板拖拽线与左边框对齐',
    JSON.stringify(splitAlign)
  )
}

app.whenReady().then(async () => {
  try {
    await run()
    console.log(`\nUI E2E passed · ${passed} 项 · 数据目录 ${home}`)
  } catch (err) {
    console.error(`\nUI E2E failed: ${err.message}`)
    try {
      const dump = await win.webContents.executeJavaScript(`({
        hasStart: Boolean(document.querySelector('.btn-primary')),
        hasComposer: Boolean(document.querySelector('.composer')),
        hasTextarea: Boolean(document.querySelector('textarea')),
        toast: document.querySelector('.toast')?.textContent ?? '',
        skeleton: document.querySelector('.empty-state')?.textContent?.slice(0, 80) ?? '',
        bodyHead: document.body.innerHTML.slice(0, 300)
      })`)
      console.error('现场：' + JSON.stringify(dump, null, 2))
    } catch {
      /* 窗口可能已关 */
    }
    console.error(`数据目录（可复看会话）：${home}`)
    process.exitCode = 1
  } finally {
    // 应用默认「关窗 = 最小化到托盘」，必须显式退出
    setTimeout(() => app.exit(process.exitCode || 0), 300)
  }
})
