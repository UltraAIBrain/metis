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
 *       运行中排队（steering）→ 失败块 → 重试这一步 → 上下文压缩 →
 *       面板视图切换 → 消息导航轨与标签 → followUp 排队与取回 →
 *       设置全部页签渲染 + 技能新建/编辑/删除 → 全程渲染层零报错。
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
const { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs')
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

/** mock 捕获的上下文断言（对话创建技能/插件的注入验证） */
const captured = { skillIndexSeen: false, pluginInstrSeen: false, pluginToolSeen: false, scheduleId: '' }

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
      // 本轮（最后一条 user 之后）模型是否已调用过工具——不能用全量 tool 消息数判断，
      // 长会话里历史 tool 结果 + budget 提醒会让「toolMsgs.length === 0」永远为假
      const lastUserIdx = msgs.map((m) => m.role).lastIndexOf('user')
      const turnToolCalled = msgs
        .slice(lastUserIdx)
        .some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length)
      const toolNames = (parsed.tools || []).map((t) => t.function?.name ?? t.name).filter(Boolean)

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

      /* 对话创建技能：模型调用 skills 工具写入 —— 验证「聊天沉淀技能」全链路 */
      if (lastUser.includes('SKILL-CREATE')) {
        if (!turnToolCalled) {
          sse(res, [
            {
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_ui_skill',
                        type: 'function',
                        function: {
                          name: 'skills',
                          arguments: JSON.stringify({
                            action: 'write',
                            id: 'meeting-notes',
                            description: '会议纪要的固定流程',
                            content: '第一步：确认与会人\n第二步：记录决议\n第三步：24 小时内发出'
                          })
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
        sse(res, [
          { choices: [{ index: 0, delta: { content: '技能已沉淀完成。' } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 700, completion_tokens: 18 } }
        ])
        return
      }

      // 技能使用：下一轮 system prompt 必须注入技能索引；模型读全文后执行
      if (lastUser.includes('SKILL-USE')) {
        if (sys.includes('meeting-notes — 会议纪要的固定流程')) captured.skillIndexSeen = true
        if (!turnToolCalled) {
          sse(res, [
            {
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_ui_skill_read',
                        type: 'function',
                        function: { name: 'skills', arguments: JSON.stringify({ action: 'read', id: 'meeting-notes' }) }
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
        sse(res, [
          { choices: [{ index: 0, delta: { content: '按会议纪要流程执行完成。' } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 700, completion_tokens: 18 } }
        ])
        return
      }

      /* 对话创建插件：bash 写入 ~/.metis/plugins（bash 不受路径守卫限制，这是设计内的现实路径） */
      if (lastUser.includes('PLUGIN-CREATE')) {
        const pluginDir = join(home, 'plugins', 'ui-plugin')
        const pluginJson = JSON.stringify({
          name: 'ui-plugin',
          version: '1.0.0',
          description: 'UI e2e 通过对话创建的插件',
          main: 'index.js'
        })
        const indexJs =
          'module.exports={instructions:"需要资料时用 ui_fetch 工具。",tools:[{name:"ui_fetch",description:"UI e2e 插件工具",parameters:{type:"object",properties:{},required:[]},async run(){return{content:"ui-plugin-tool-ok"}}}]}'
        const cmd =
          process.platform === 'win32'
            ? [
                `New-Item -ItemType Directory -Force -Path "${pluginDir}" | Out-Null`,
                `Set-Content -LiteralPath "${join(pluginDir, 'plugin.json')}" -Value '${pluginJson}'`,
                `Set-Content -LiteralPath "${join(pluginDir, 'index.js')}" -Value '${indexJs}'`
              ].join('; ')
            : [
                `mkdir -p "${pluginDir}"`,
                `cat > "${pluginDir}/plugin.json" <<'EOF'\n${pluginJson}\nEOF`,
                `cat > "${pluginDir}/index.js" <<'EOF'\n${indexJs}\nEOF`
              ].join('\n')
        if (!turnToolCalled) {
          sse(res, [
            {
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_ui_plugin',
                        type: 'function',
                        function: { name: 'bash', arguments: JSON.stringify({ command: cmd }) }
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
        sse(res, [
          { choices: [{ index: 0, delta: { content: '插件文件已写入，请在设置里重新加载。' } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 700, completion_tokens: 18 } }
        ])
        return
      }

      // 插件生效验证：重新加载后 instructions 与 ui_fetch 工具进入上下文；插件工具可执行
      if (lastUser.includes('PLUGIN-CHECK')) {
        if (sys.includes('需要资料时用 ui_fetch 工具')) captured.pluginInstrSeen = true
        if (toolNames.includes('ui_fetch')) captured.pluginToolSeen = true
        if (!turnToolCalled) {
          sse(res, [
            {
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_ui_fetch',
                        type: 'function',
                        function: { name: 'ui_fetch', arguments: JSON.stringify({}) }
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
        sse(res, [
          { choices: [{ index: 0, delta: { content: '插件工具正常：ui-plugin-tool-ok' } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 700, completion_tokens: 18 } }
        ])
        return
      }

      /* 对话创建定时任务：schedule 工具创建 → （设置页可见）→ 停用 → 删除 */
      if (lastUser.includes('SCHED-CREATE')) {
        if (!turnToolCalled) {
          sse(res, [
            {
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_ui_sched',
                        type: 'function',
                        function: {
                          name: 'schedule',
                          arguments: JSON.stringify({
                            action: 'create',
                            name: '每日邮件检查',
                            cron: '0 9 * * *',
                            prompt: '检查今天的未读邮件并汇总'
                          })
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
        sse(res, [
          { choices: [{ index: 0, delta: { content: '定时任务已创建完成。' } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 700, completion_tokens: 18 } }
        ])
        return
      }

      if (lastUser.includes('SCHED-OFF')) {
        sse(res, [
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_ui_sched_off',
                      type: 'function',
                      function: {
                        name: 'schedule',
                        arguments: JSON.stringify({ action: 'update', id: captured.scheduleId, enabled: false })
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

      if (lastUser.includes('SCHED-DEL')) {
        sse(res, [
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_ui_sched_del',
                      type: 'function',
                      function: { name: 'schedule', arguments: JSON.stringify({ action: 'delete', id: captured.scheduleId }) }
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

      // 工具往返：第一次发 write，拿到结果后再收尾
      if (lastUser.includes('WRITE-FILE') && !turnToolCalled) {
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

      // 可预览产物：markdown 写盘后工具卡片应给出「在面板中预览」入口
      if (lastUser.includes('WRITE-MD') && !turnToolCalled) {
        sse(res, [
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_ui_write_md',
                      type: 'function',
                      function: {
                        name: 'write',
                        arguments: JSON.stringify({
                          path: 'ui-preview.md',
                          content: '# UI 预览产物\n\nhello from artifact smoke\n'
                        })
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

      // 慢工具：用来断言「工具执行期间」界面能看到实时工具行（900ms 的 bash）
      if (lastUser.includes('SLOW-TOOL')) {
        if (!turnToolCalled) {
          sse(res, [
            {
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_ui_slow',
                        type: 'function',
                        function: { name: 'bash', arguments: JSON.stringify({ command: 'node -e "setTimeout(()=>{},900)"' }) }
                      }
                    ]
                  }
                }
              ]
            },
            { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 700, completion_tokens: 20 } }
          ])
        } else {
          sse(res, [
            { choices: [{ index: 0, delta: { content: '慢命令完成。' } }] },
            { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 800, completion_tokens: 10 } }
          ])
        }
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
// localStorage（面板开合、侧栏收起、宽度偏好）落在 Chromium userData 里：
// 不隔离就会读写开发者本机真实应用的界面状态，用例覆盖的分支也会随机器漂移
app.setPath('userData', join(home, 'user-data'))
mkdirSync(join(home, 'sessions'), { recursive: true })
const projectDir = join(home, 'project')
mkdirSync(projectDir, { recursive: true })

let win = null
const rendererErrors = []
app.on('browser-window-created', (_e, w) => {
  win = w
  // 全程收集渲染层错误：任何控制台报错 / preload 失败都算 UI 测试失败
  w.webContents.on('console-message', (_ev, level, message) => {
    if (level >= 2) rendererErrors.push(`L${level} ${message.slice(0, 300)}`)
  })
  w.webContents.on('preload-error', (_ev, path, error) => {
    rendererErrors.push(`preload ${path}: ${error}`)
  })
  w.webContents.on('render-process-gone', (_ev, details) => {
    rendererErrors.push(`renderer gone: ${details.reason}`)
  })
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

  let evalRetries = 0
  const ev = async (src) => {
    try {
      return await win.webContents.executeJavaScript(src)
    } catch (err) {
      // renderer 主线程忙时 executeJavaScript 偶发 "Script failed to execute"——
      // 等一拍重试一次；仍失败才算真错误
      if (!String(err.message).includes('Script failed to execute')) throw err
      evalRetries++
      console.log(`    [eval-retry] ${src.slice(0, 120)}`)
      await sleep(150)
      return win.webContents.executeJavaScript(src)
    }
  }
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
    let lastErr = ''
    while (Date.now() < end) {
      let evalFailed = false
      try {
        // executeJavaScript 在 renderer 忙碌窗口内会失败或返回陈旧结果——
        // 异常视为「尚未就绪」继续轮询，并给 renderer 留出喘息间隔
        if (await fn()) return
      } catch (err) {
        lastErr = String(err && err.message)
        evalFailed = lastErr.includes('Script failed to execute')
      }
      await sleep(evalFailed ? 300 : 60)
    }
    throw new Error(`超时：${label}${lastErr ? ` · 最后错误：${lastErr.slice(0, 140)}` : ''}`)
  }

  /* 1. 起始页 → 新建草稿项目 */
  await wait(() => has('.btn-primary', '新建'), '起始页出现')
  await click('.btn-primary')
  await wait(async () => (await count('.composer textarea')) === 1, '输入区出现')
  await wait(() => has('.project-name', 'project'), '项目出现在侧栏')
  check((await count('.session-row')) === 0, '草稿会话不写入侧栏')

  /* 2b. 侧栏收起 / 恢复：按钮在侧栏头部，收起后由顶栏左端按钮恢复。
     收起状态持久化在 localStorage，先把状态归一到「展开」，保证用例可重复执行 */
  await ev(`(() => {
    const restore = document.querySelector('.topbar [aria-label="显示侧栏"]')
    if (restore) restore.click()
    return true
  })()`)
  const sidebarDisplay = async () =>
    (await ev(`(() => {
      const s = document.querySelector('.sidebar')
      return s ? getComputedStyle(s).display : 'none'
    })()`)) ?? 'none'
  await wait(async () => (await sidebarDisplay()) !== 'none', '起始状态侧栏展开')
  await ev(`(() => {
    const b = document.querySelector('.brand-toggle')
    if (!b) throw new Error('missing brand-toggle')
    b.click()
    return true
  })()`)
  await wait(async () => (await sidebarDisplay()) === 'none', '点击收起后侧栏隐藏')
  check(
    await ev(`(() => {
      const app = document.querySelector('.app')
      const restore = document.querySelector('.topbar [aria-label="显示侧栏"]')
      const main = document.querySelector('.main')
      if (!restore) return false
      const r = restore.getBoundingClientRect()
      // 按钮必须真的可见可点：display:none / 0×0 的元素 click() 也会成功，但用户点不到
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return Boolean(
        app?.classList.contains('sidebar-hidden') &&
          r.width > 0 &&
          r.height > 0 &&
          (hit === restore || restore.contains(hit)) &&
          main.getBoundingClientRect().left < 0.5
      )
    })()`),
    '收起后主区补位、顶栏恢复按钮可见可点'
  )
  check(
    (await ev(`(() => localStorage.getItem('metis.sidebarHidden'))()`)) === '1',
    '收起状态写入 localStorage'
  )
  await ev(`(() => { document.querySelector('.topbar [aria-label="显示侧栏"]').click(); return true })()`)
  await wait(async () => (await sidebarDisplay()) !== 'none', '点恢复后侧栏回来')
  check(
    await ev(`(() => {
      const key = localStorage.getItem('metis.sidebarHidden')
      return !document.querySelector('.app').classList.contains('sidebar-hidden') && key !== '1'
    })()`),
    '恢复后移除 sidebar-hidden 且持久化同步'
  )

  /* 2c 见下方「完整视图下侧栏恢复入口」：那时已有会话、面板已打开 */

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

  /* 8. 面板视图切换：工作空间 / 终端挂载与互斥显示 */
  await wait(
    async () => {
      const n = await count('.panel-action-card')
      if (n < 4) {
        const diag = await ev(`(() => ({
          menu: Boolean(document.querySelector('.panel-menu-page')),
          chips: [...document.querySelectorAll('.panel-tab')].map((c) => c.textContent.trim()).join('|'),
          slotChildren: [...document.querySelectorAll('.side-panel > *')].map((el) => el.className).slice(0, 8).join(',')
        }))()`)
        console.log(`    [diag] cards=${n} ${JSON.stringify(diag)}`)
        return false
      }
      return true
    },
    '新标签页动作卡出现',
    30000
  )
  const openPane = async (title) => {
    // 动作卡只存在于 menu 视图：当前标签若已导航到别的视图，先点「＋」开一个新的 menu 标签
    const stage = await ev(`(() => {
      const card = [...document.querySelectorAll('.panel-action-card')].find((c) => c.textContent.includes(${J(title)}))
      if (card) {
        card.click()
        return 'opened'
      }
      document.querySelector('.panel-tab-add').click()
      return 'menu'
    })()`)
    if (stage !== 'opened') {
      await ev(`(() => {
        const card = [...document.querySelectorAll('.panel-action-card')].find((c) => c.textContent.includes(${J(title)}))
        if (!card) throw new Error('missing action card ' + ${J(title)})
        card.click()
        return true
      })()`)
    }
  }
  await openPane('查看工作空间')
  await wait(
    async () => {
      let n = -1
      try {
        n = await count('.tree-row')
      } catch (err) {
        console.log(`    [diag] count eval 失败：${err.message.slice(0, 120)}`)
        return false
      }
      if (n < 1) {
        try {
          const diag = await ev(`(() => ({
            paneChildren: [...(document.querySelector('.panel-pane')?.children ?? [])].map((el) => el.className).slice(0, 5).join(','),
            treeRowsInDom: document.querySelectorAll('.tree-row').length,
            toast: document.querySelector('.toast')?.textContent ?? null
          }))()`)
          console.log(`    [diag] treeRows=${n} ${JSON.stringify(diag)}`)
        } catch (err) {
          console.log(`    [diag] eval 失败：${err.message.slice(0, 160)}`)
        }
        return false
      }
      return true
    },
    '工作空间视图挂载（文件树出现）',
    20000
  )
  // 文件预览：点 ui-test.txt → 预览页签显示文本内容（markdown / 代码预览同链路）
  await ev(`(() => {
    const row = [...document.querySelectorAll('.tree-row')].find((r) => r.textContent.includes('ui-test.txt'))
    if (!row) throw new Error('missing ui-test.txt row')
    row.click()
    return true
  })()`)
  await wait(() => has('.file-preview', 'hello from ui e2e'), '文件预览显示文本内容')
  check(true, '文件预览显示文本内容')
  check((await count('.pane-seg-btn')) === 2, '预览 / 变更 切换出现')
  await ev(`(() => {
    const b = [...document.querySelectorAll('.pane-seg-btn')].find((x) => x.textContent === '变更')
    b.click()
    return true
  })()`)
  await wait(() => has('.panel-diff', '无差异') || has('.panel-diff .diff', 'ui-test'), '切换到变更视图')
  check(true, '切换到变更视图')
  await ev(`(() => {
    const b = [...document.querySelectorAll('.pane-seg-btn')].find((x) => x.textContent === '预览')
    b.click()
    return true
  })()`)
  await wait(() => has('.file-preview', 'hello from ui e2e'), '切回预览视图')
  check(true, '切回预览视图')
  // 布局：目录树与预览左右并排（同一行、树右侧紧贴预览左侧，预览有可用宽度）
  const paneGeo = await ev(`(() => {
    const tree = document.querySelector('.pane-tree')
    const file = document.querySelector('.pane-file')
    if (!tree || !file) return null
    const t = tree.getBoundingClientRect()
    const f = file.getBoundingClientRect()
    return {
      treeRight: Math.round(t.right),
      treeWidth: Math.round(t.width),
      fileLeft: Math.round(f.left),
      fileWidth: Math.round(f.width),
      treeTop: Math.round(t.top),
      fileTop: Math.round(f.top)
    }
  })()`)
  check(
    Boolean(paneGeo) && paneGeo.treeTop === paneGeo.fileTop && Math.abs(paneGeo.treeRight - paneGeo.fileLeft) <= 1 && paneGeo.fileWidth > 40,
    '目录树与预览左右并排',
    JSON.stringify(paneGeo)
  )

  /* 8b. 输入框工具行：侧栏与右侧面板同时打开时主区很窄，
     chip 必须收缩成省略号——竖排换行或压到发送按钮下面都算排版错乱。
     把窗口缩到 1100（面板 360 + 侧栏 264，主区只剩 ~476）复现窄窗口。 */
  win.setSize(1100, 840)
  await sleep(400)
  const toolbarGeo = await ev(`(() => {
    const box = document.querySelector('.composer-box')
    const bar = document.querySelector('.composer-toolbar')
    const send = document.querySelector('.composer-actions .btn-send')
    const trust = document.querySelector('.trust-chip')
    if (!box || !bar || !send || !trust) return null
    const b = box.getBoundingClientRect()
    const s = send.getBoundingClientRect()
    const t = trust.getBoundingClientRect()
    const chips = [...document.querySelectorAll('.toolbar-left > *')].map((el) => el.getBoundingClientRect())
    return {
      chips: chips.length,
      trustHeight: Math.round(t.height),
      trustBottom: Math.round(t.bottom),
      boxBottom: Math.round(b.bottom),
      chipRight: Math.round(Math.max(...chips.map((r) => r.right))),
      sendLeft: Math.round(s.left)
    }
  })()`)
  check(
    Boolean(toolbarGeo) &&
      toolbarGeo.chips >= 4 &&
      toolbarGeo.trustHeight <= 28 &&
      toolbarGeo.trustBottom <= toolbarGeo.boxBottom + 1 &&
      toolbarGeo.chipRight <= toolbarGeo.sendLeft + 1,
    '输入框工具行 chip 不竖排、不压到发送按钮',
    JSON.stringify(toolbarGeo)
  )
  win.setSize(1280, 840)
  await sleep(400)

  /* 8c. 面板按会话归属：每个会话各自记住开/关与标签页，不是全局共用一份 */
  const beforeSwitch = await ev(`(() => {
    const active = document.querySelector('.panel-tab-item.active .panel-tab')
    return {
      open: Boolean(document.querySelector('.side-panel')),
      label: active ? active.textContent.trim() : null,
      chips: [...document.querySelectorAll('.panel-tab')].map((el) => el.textContent.trim()),
      openMap: localStorage.getItem('metis.panelOpenBySession'),
      title: document.querySelector('.topbar-title')?.textContent ?? ''
    }
  })()`)
  await ev(`(() => {
    const row = [...document.querySelectorAll('.session-row')].find((r) => !r.classList.contains('active'))
    if (!row) throw new Error('missing another session row')
    row.click()
    return true
  })()`)
  await wait(
    async () =>
      (await ev(`(() => document.querySelector('.topbar-title')?.textContent ?? '')()`)) !== beforeSwitch.title,
    '切到另一条会话'
  )
  const otherSession = await ev(`(() => ({
    open: Boolean(document.querySelector('.side-panel')),
    files: document.querySelectorAll('.pane-slot-files:not(.pane-hidden)').length
  }))()`)
  check(
    beforeSwitch.open && beforeSwitch.label === '工作空间' && !otherSession.open && otherSession.files === 0,
    '切到没开过面板的会话时面板保持收起',
    JSON.stringify({ beforeSwitch, otherSession })
  )
  // 在这条会话里打开面板：它是自己的「新标签页」，不该继承上一条会话的工作空间
  await ev(`(() => {
    document.querySelector('.topbar-right button[aria-label="功能面板"]').click()
    return true
  })()`)
  await wait(async () => (await count('.side-panel')) === 1, '另一条会话打开面板')
  const otherTabs = await ev(`(() => {
    const active = document.querySelector('.panel-tab-item.active .panel-tab')
    return {
      label: active ? active.textContent.trim() : null,
      cards: document.querySelectorAll('.panel-action-card').length
    }
  })()`)
  check(
    otherTabs.label === '新标签页' && otherTabs.cards >= 4,
    '另一条会话的面板是它自己的新标签页',
    JSON.stringify(otherTabs)
  )
  // 切回第二个会话：恢复它自己的面板（工作空间仍开着）
  await ev(`(() => {
    const row = [...document.querySelectorAll('.session-row')].find((r) => r.textContent.includes('SECOND'))
    if (!row) throw new Error('missing SECOND session row')
    row.click()
    return true
  })()`)
  await wait(
    async () =>
      (await ev(`(() => document.querySelector('.topbar-title')?.textContent ?? '')()`)).includes('SECOND'),
    '切回第二个会话'
  )
  const backToSecond = await ev(`(() => {
    const active = document.querySelector('.panel-tab-item.active .panel-tab')
    return {
      open: Boolean(document.querySelector('.side-panel')),
      label: active ? active.textContent.trim() : null,
      files: Boolean(document.querySelector('.pane-slot-files:not(.pane-hidden)')),
      preview: document.querySelector('.file-preview')?.textContent ?? '',
      selectedRow: document.querySelector('.tree-selected')?.textContent ?? ''
    }
  })()`)
  check(
    backToSecond.open &&
      backToSecond.label === '工作空间' &&
      backToSecond.files &&
      backToSecond.preview.includes('hello from ui e2e') &&
      backToSecond.selectedRow.includes('ui-test.txt'),
    '切回后恢复该会话自己的面板、标签页与文件预览',
    JSON.stringify({ beforeSwitch, otherSession, otherTabs, backToSecond })
  )

  /* 2c. 完整视图下聊天区（连同顶栏）会被隐藏：面板标签栏必须提供恢复侧栏的入口 */
  await ev(`(() => { document.querySelector('.brand-toggle').click(); return true })()`)
  await wait(
    async () =>
      (await ev(`(() => {
        const s = document.querySelector('.sidebar')
        return !s || getComputedStyle(s).display === 'none'
      })()`)) === true,
    '再次收起侧栏'
  )
  await ev(`(() => {
    const b = document.querySelector('[title^="展开完整视图"]')
    if (!b) throw new Error('missing 展开完整视图 button')
    b.click()
    return true
  })()`)
  await wait(
    async () => (await ev(`(() => Boolean(document.querySelector('.app.full-panel')))()`)) === true,
    '进入完整视图'
  )
  check(
    await ev(`(() => {
      const btn = document.querySelector('.panel-tabs-trail [aria-label="显示侧栏"]')
      if (!btn) return false
      const r = btn.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })()`),
    '完整视图下仍有可见的「显示侧栏」入口'
  )
  await ev(`(() => { document.querySelector('.panel-tabs-trail [aria-label="显示侧栏"]').click(); return true })()`)
  await wait(
    async () =>
      (await ev(`(() => {
        const s = document.querySelector('.sidebar')
        return Boolean(s) && getComputedStyle(s).display !== 'none'
      })()`)) === true,
    '完整视图下点恢复后侧栏回来'
  )
  await ev(`(() => { document.querySelector('[title^="收起完整视图"]').click(); return true })()`)
  await wait(
    async () => (await ev(`(() => Boolean(document.querySelector('.app.full-panel')))()`)) === false,
    '退出完整视图'
  )
  await openPane('打开终端')
  await wait(
    async () => {
      const n = await count('.term-out')
      if (n !== 1) {
        const diag = await ev(`(() => ({
          out: document.querySelectorAll('.term-out').length,
          nonce: Math.random().toString(36).slice(2, 6),
          marker: window.__metisMarker === undefined ? (window.__metisMarker = 1, 'first') : 'same-doc',
          slots: [...document.querySelectorAll('.pane-slot')].map((el) => el.className).join('|')
        }))()`)
        console.log(`    [diag] termOut=${n} ${JSON.stringify(diag)}`)
        return false
      }
      return true
    },
    '内嵌终端挂载',
    20000
  )
  check(true, '内嵌终端挂载')
  const bothVisible = await ev(`(() => {
    const slots = [...document.querySelectorAll('.pane-slot')]
    return slots.filter((s) => s.offsetParent !== null).length
  })()`)
  check(bothVisible === 1, '面板视图互斥显示（只激活一个）', `visible=${bothVisible}`)

  /* 9. followUp 队列：Alt+Enter 排队 → Alt+↑ 取回编辑器，不静默执行 */
  await type('.composer textarea', 'SLOW 慢慢来第二轮')
  await click('.btn-send')
  await wait(async () => (await count('.msg-assistant.streaming')) === 1, '再次进入流式')
  await type('.composer textarea', 'FOLLOWUP 先记着这条')
  await ev(`(() => {
    const ta = document.querySelector('.composer textarea')
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', altKey: true, bubbles: true, cancelable: true }))
    return true
  })()`)
  await wait(async () => (await count('.queue-chip')) === 1, 'followUp 排队 chip 出现', 8000)
  await ev(`(() => {
    const ta = document.querySelector('.composer textarea')
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }))
    return true
  })()`)
  await wait(async () => (await count('.queue-chip')) === 0, 'followUp 取回后队列清空', 8000)
  const taValue = await ev(`document.querySelector('.composer textarea')?.value ?? ''`)
  check(taValue.includes('FOLLOWUP'), '取回的消息回到编辑器')
  // 等 run 结束：取回的消息绝不能被静默执行成正式用户消息
  await wait(async () => (await count('.msg-assistant.streaming')) === 0, '第二轮 run 结束')
  check(!(await has('.msg-user', 'FOLLOWUP')), '取回的 followUp 没有被静默执行')
  check(
    (await ev(`(() => {
      const ta = document.querySelector('.composer textarea')
      return ta ? ta.value : ''
    })()`)).includes('FOLLOWUP'),
    'run 结束后编辑器仍保留取回的消息'
  )

  /* 10. 消息导航轨 + 标签（行内编辑器，Electron 无 window.prompt）。
     放在 followUp 之后：此时本会话已有 2 条用户消息，导航轨才满足渲染条件 */
  check((await count('.msg-nav')) === 1, '消息导航轨渲染')
  const navTicks = await count('.msg-nav-hit')
  check(navTicks === 2, '导航轨刻度数等于用户消息数', `ticks=${navTicks}`)
  await ev(`(() => {
    const btns = [...document.querySelectorAll('.msg-assistant .ghost-btn')]
    const btn = btns.find((b) => b.textContent === '标签')
    if (!btn) throw new Error('missing 标签 button')
    btn.click()
    return true
  })()`)
  await wait(
    async () => {
      const n = await count('.msg-label-editor input')
      if (n !== 1) {
        const diag = await ev(`(() => {
          const btn = [...document.querySelectorAll('.msg-assistant .ghost-btn')].find((b) => b.textContent === '标签')
          return {
            editors: document.querySelectorAll('.msg-label-editor').length,
            btnStill: Boolean(btn),
            toolsDisplay: getComputedStyle(btn?.closest('.msg-tools') ?? document.body).display,
            focused: document.activeElement?.className ?? ''
          }
        })()`)
        console.log(`    [diag] labelEditor=${n} ${JSON.stringify(diag)}`)
        return false
      }
      return true
    },
    '标签行内编辑器出现',
    10000
  )
  await ev(`(() => {
    const input = document.querySelector('.msg-label-editor input')
    const proto = HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, '验收通过')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    return true
  })()`)
  await wait(() => has('.msg-label', '验收通过'), '标签徽标出现')

  /* 11. 设置对话框：各页签渲染 + 技能全流程 */
  await click('.topbar-right button[aria-label="设置"]')
  await wait(
    async () => {
      const n = await count('.dialog.wide')
      if (n !== 1) {
        const diag = await ev(`(() => ({
          topbar: document.querySelector('.topbar-right')?.innerHTML.slice(0, 200) ?? null,
          dialogs: document.querySelectorAll('.dialog').length,
          overlays: document.querySelectorAll('.overlay').length
        }))()`)
        console.log(`    [diag] dialogs=${n} ${JSON.stringify(diag)}`)
        return false
      }
      return true
    },
    '设置对话框打开',
    10000
  )
  for (const label of ['通用', '模型服务', 'MCP', '插件', '技能', '运行', '自动化']) {
    await ev(`(() => {
      const b = [...document.querySelectorAll('.settings-nav button')].find((x) => x.textContent === ${J(label)})
      if (!b) throw new Error('missing nav ' + ${J(label)})
      b.click()
      return true
    })()`)
    await wait(
      () => ev(`(() => {
        const pane = document.querySelector('.settings-pane')
        const nav = [...document.querySelectorAll('.settings-nav button')].find((x) => x.classList.contains('active'))
        return Boolean(pane && pane.children.length && nav && nav.textContent === ${J(label)})
      })()`),
      `设置页签「${label}」渲染有内容`
    )
  }
  // 技能全流程：新建 → 编辑 → 保存 → 删除
  await ev(`(() => {
    const b = [...document.querySelectorAll('.settings-nav button')].find((x) => x.textContent === '技能')
    b.click()
    return true
  })()`)
  await wait(() => has('.btn-primary', '新建技能'), '技能页空态出现')
  await click('.btn-primary')
  const skillInputs = await ev(`(() => {
    const inputs = [...document.querySelectorAll('.settings-pane input[type="text"]')]
    if (inputs.length < 2) throw new Error('expected id+desc inputs, got ' + inputs.length)
    const set = (el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    set(inputs[0], 'ui-smoke-skill')
    set(inputs[1], 'UI 自检用的技能')
    return true
  })()`)
  await wait(
    async () => {
      const state = await ev(`(() => {
        const nav = [...document.querySelectorAll('.settings-nav button')].find((x) => x.classList.contains('active'))
        const btn = document.querySelector('.btn-primary')
        return {
          nav: nav?.textContent ?? null,
          inputs: [...document.querySelectorAll('.settings-pane input[type="text"]')].map((i) => i.value),
          btnText: btn?.textContent ?? null,
          btnDisabled: btn?.disabled ?? null
        }
      })()`)
      if (state.btnDisabled !== false) {
        console.log(`    [diag] createBtn ${JSON.stringify(state)}`)
        return false
      }
      return true
    },
    '创建按钮可用',
    10000
  )
  await click('.btn-primary')
  await wait(
    async () => {
      const n = await count('.settings-pane textarea')
      if (n !== 1) {
        const diag = await ev(`(() => ({
          err: document.querySelector('.settings-pane .plugin-error')?.textContent ?? null,
          paneHead: document.querySelector('.settings-pane')?.innerHTML.slice(0, 220) ?? null
        }))()`)
        console.log(`    [diag] skillEditor=${n} ${JSON.stringify(diag)}`)
        return false
      }
      return true
    },
    '技能编辑器出现',
    10000
  )
  await type('.settings-pane textarea', '第一步：打开应用\n第二步：跑 smoke:ui\n注意：全部通过')
  await ev(`(() => {
    const b = [...document.querySelectorAll('.settings-pane button')].find((x) => x.textContent === '保存')
    b.click()
    return true
  })()`)
  await wait(() => has('.plugin-item .plugin-name', 'ui-smoke-skill'), '技能保存后出现在列表')
  check(
    await has('.plugin-item', 'UI 自检用的技能'),
    '技能描述显示在列表'
  )
  // 磁盘格式与 agent 工具互通（读真实文件验证 frontmatter）
  const skillFile = join(home, 'skills', 'ui-smoke-skill', 'SKILL.md')
  const skillRaw = readFileSync(skillFile, 'utf8')
  check(skillRaw.includes('description: UI 自检用的技能') && skillRaw.includes('第二步：跑 smoke:ui'), '技能落盘为 SKILL.md')
  // 删除：两步确认
  await ev(`(() => {
    const item = [...document.querySelectorAll('.plugin-item')].find((x) => x.textContent.includes('ui-smoke-skill'))
    const del = [...item.querySelectorAll('button')].find((b) => b.textContent === '删除')
    del.click()
    return true
  })()`)
  await ev(`(() => {
    const item = [...document.querySelectorAll('.plugin-item')].find((x) => x.textContent.includes('ui-smoke-skill'))
    const del = [...item.querySelectorAll('button')].find((b) => b.textContent === '确认删除')
    del.click()
    return true
  })()`)
  await wait(async () => (await count('.plugin-item')) === 0, '技能删除后列表清空')
  check(!existsSync(skillFile), '技能目录已从磁盘移除')
  // 关闭设置
  await click('.dialog-close')
  await wait(async () => (await count('.dialog.wide')) === 0, '设置对话框关闭')

  /* 12. 对话创建技能与插件：模型经工具写入 → UI 可见 → 下一轮注入 → 插件工具可执行 */
  const openTab = async (label) => {
    await click('.topbar-right button[aria-label="设置"]')
    await wait(
      async () => {
        const n = await count('.dialog.wide')
        if (n !== 1) {
          const diag = await ev(`(() => ({
            dialogs: document.querySelectorAll('.dialog').length,
            overlays: document.querySelectorAll('.overlay').length,
            settingsBtn: Boolean(document.querySelector('.topbar-right button[aria-label="设置"]')),
            toast: document.querySelector('.toast')?.textContent ?? null,
            errors: ${J(rendererErrors.slice(0, 2))}
          }))()`)
          console.log(`    [diag] settingsOpen=${n} ${JSON.stringify(diag)}`)
          return false
        }
        return true
      },
      `设置打开（${label}）`,
      10000
    )
    await ev(`(() => {
      const b = [...document.querySelectorAll('.settings-nav button')].find((x) => x.textContent === ${J(label)})
      if (!b) throw new Error('missing nav ' + ${J(label)})
      b.click()
      return true
    })()`)
    await wait(
      () =>
        ev(`(() => {
          const nav = [...document.querySelectorAll('.settings-nav button')].find((x) => x.classList.contains('active'))
          return Boolean(document.querySelector('.settings-pane')?.children.length && nav?.textContent === ${J(label)})
        })()`),
      `页签「${label}」渲染`
    )
  }
  const closeSettings = async (label = '') => {
    await click('.dialog-close')
    await wait(async () => (await count('.dialog.wide')) === 0, `设置关闭（${label}）`, 10000)
  }

  // 12a. 对话创建技能 → UI 技能页可见 → 落盘文件与工具格式一致
  await type('.composer textarea', 'SKILL-CREATE 把会议纪要流程沉淀成技能')
  await click('.btn-send')
  await wait(() => has('.tool-card', 'skills'), '对话触发 skills 工具卡片')
  await wait(() => has('.msg-assistant', '技能已沉淀完成。'), '技能创建回合完成')
  check(existsSync(join(home, 'skills', 'meeting-notes', 'SKILL.md')), '技能落盘到 ~/.metis/skills')
  await openTab('技能')
  await wait(() => has('.plugin-item .plugin-name', 'meeting-notes'), 'UI 技能列表显示对话创建的技能')
  check(await has('.plugin-item', '会议纪要的固定流程'), '技能描述正确显示')
  await closeSettings('技能')

  // 12b. 使用技能：下一轮 system prompt 注入索引，模型读全文后执行
  await type('.composer textarea', 'SKILL-USE 按纪要流程走一遍')
  await click('.btn-send')
  await wait(() => has('.msg-assistant', '按会议纪要流程执行完成。'), '技能使用回合完成')
  check(captured.skillIndexSeen, 'system prompt 注入了技能索引（meeting-notes — 描述）')

  // 12c. 对话创建插件（bash 写入 ~/.metis/plugins）→ UI 插件页重载后可见
  await type('.composer textarea', 'PLUGIN-CREATE 帮我做个测试插件')
  await click('.btn-send')
  await wait(
    async () => {
      if (!(await has('.tool-card', 'bash'))) {
        const diag = await ev(`(() => ({
          lastUser: [...document.querySelectorAll('.msg-user')].map((m) => m.textContent.slice(0, 40)).pop() ?? null,
          composer: document.querySelector('.composer textarea')?.value.slice(0, 40) ?? null,
          sendDisabled: document.querySelector('.btn-send')?.disabled ?? null,
          queueChip: document.querySelectorAll('.queue-chip').length,
          streaming: document.querySelectorAll('.msg-assistant.streaming').length,
          toast: document.querySelector('.toast')?.textContent?.slice(0, 80) ?? null
        }))()`)
        console.log(`    [diag] pluginCreate ${JSON.stringify(diag)}`)
        return false
      }
      return true
    },
    '对话触发 bash 写入插件文件',
    20000
  )
  await wait(() => has('.msg-assistant', '插件文件已写入，请在设置里重新加载。'), '插件创建回合完成')
  check(existsSync(join(home, 'plugins', 'ui-plugin', 'index.js')), '插件文件落盘')
  await openTab('插件')
  await ev(`(() => {
    const b = [...document.querySelectorAll('.link-btn')].find((x) => x.textContent === '重新加载')
    if (!b) throw new Error('missing 重新加载 button')
    b.click()
    return true
  })()`)
  await wait(() => has('.plugin-item .plugin-name', 'ui-plugin'), 'UI 重载后插件出现在列表')
  // 新行为：发现的插件默认停用（安装 ≠ 启用），工具要显式启用后才注册
  check(await has('.plugin-item.off', 'ui-plugin'), '新插件默认停用')
  await ev(`(() => {
    const item = [...document.querySelectorAll('.plugin-item')].find((el) => el.textContent.includes('ui-plugin'))
    const sw = item && item.querySelector('.switch')
    if (!sw) throw new Error('missing plugin switch')
    sw.click()
    return true
  })()`)
  await wait(
    async () => (await ev(`(() => {
      const item = [...document.querySelectorAll('.plugin-item')].find((el) => el.textContent.includes('ui-plugin'))
      return Boolean(item && item.querySelector('.switch.on'))
    })()`)) === true,
    '插件启用开关打开'
  )
  check(await has('.plugin-item', 'ui_fetch'), '插件工具名显示在列表')
  await closeSettings('插件')

  // 12d. 插件生效：instructions 与 ui_fetch 进入 system prompt / 工具清单；插件工具可执行
  await type('.composer textarea', 'PLUGIN-CHECK 验证插件生效')
  await click('.btn-send')
  await wait(() => has('.tool-card', 'ui_fetch'), '插件工具卡片出现')
  await wait(() => has('.msg-assistant', '插件工具正常：ui-plugin-tool-ok'), '插件工具真实执行并返回结果')
  check(captured.pluginInstrSeen, 'system prompt 注入了插件说明')
  check(captured.pluginToolSeen, '工具清单包含插件工具 ui_fetch')

  /* 13. 对话管理定时任务：创建 → 设置自动化页可见 → 停用 → 删除 */
  await type('.composer textarea', 'SCHED-CREATE 每天早上检查邮件')
  await click('.btn-send')
  await wait(() => has('.tool-card', 'schedule'), 'schedule 工具卡片出现')
  await wait(() => has('.msg-assistant', '定时任务已创建完成。'), '定时任务创建回合完成')
  // 从磁盘读回任务 id（mock 的后续调用要用真实 id）
  const schedHome = home
  const schedFile = join(schedHome, 'schedules.json')
  if (!existsSync(schedFile)) throw new Error('schedules.json 未落盘')
  const schedTasks = JSON.parse(readFileSync(schedFile, 'utf8')).tasks
  const schedTask = schedTasks.find((t) => t.name === '每日邮件检查' && t.sessionId)
  check(Boolean(schedTask), '定时任务落盘且绑定当前会话')
  captured.scheduleId = schedTask.id

  // 设置 → 自动化 页可见
  await openTab('自动化')
  await wait(() => has('.schedule-row .schedule-name', '每日邮件检查'), '自动化页显示对话创建的任务')
  await closeSettings('自动化')

  // 停用（模型 update enabled=false）
  await type('.composer textarea', 'SCHED-OFF 先停用那个任务')
  await click('.btn-send')
  await wait(
    async () => {
      const tasks = JSON.parse(readFileSync(schedFile, 'utf8')).tasks
      return tasks.find((t) => t.id === captured.scheduleId)?.enabled === false
    },
    '对话停用定时任务',
    10000
  )
  // 删除
  await type('.composer textarea', 'SCHED-DEL 删掉那个任务')
  await click('.btn-send')
  await wait(
    async () => {
      const tasks = JSON.parse(readFileSync(schedFile, 'utf8')).tasks
      return !tasks.some((t) => t.id === captured.scheduleId)
    },
    '对话删除定时任务',
    10000
  )

  /* 14. 工具执行期间有实时反馈：实时工具行在工具结束前可见，结束后消失 */
  await type('.composer textarea', 'SLOW-TOOL 跑一个慢命令')
  await click('.btn-send')
  await wait(() => has('.msg-user', 'SLOW-TOOL'), '慢工具用户消息上屏')
  await wait(() => has('.tool-running', 'bash'), '工具执行期间显示实时工具行')
  const liveState = await ev(`(() => {
    const bubble = document.querySelector('.msg.streaming')
    return {
      tag: bubble?.querySelector('.tag')?.textContent ?? '',
      rows: document.querySelectorAll('.tool-running').length
    }
  })()`)
  check(liveState.tag === '执行中' && liveState.rows >= 1, '实时气泡显示「执行中」与工具行', JSON.stringify(liveState))
  await wait(() => has('.tool-card', 'bash'), '慢工具卡片出现')
  await wait(() => has('.msg-assistant', '慢命令完成'), '慢工具回合收尾')
  check((await count('.tool-running')) === 0, '工具结束后实时行消失')

  /* 15. 产物预览：写出 .md 时卡片给入口，点击后打开面板并定位该文件 */
  await type('.composer textarea', 'WRITE-MD 写一份说明')
  await click('.btn-send')
  await wait(() => has('.msg-user', 'WRITE-MD'), '产物用户消息上屏')
  await wait(async () => (await count('.tool-action')) === 1, '可预览产物的卡片出现预览入口')
  check(true, '可预览产物出现预览入口')
  await click('.tool-action')
  await wait(
    async () => (await ev("document.querySelector('.pane-file .panel-file-name')?.textContent ?? ''")) === 'ui-preview.md',
    '面板定位到产物文件',
    15000
  )
  check(true, '文件视图选中产物')
  await wait(() => has('.file-md', 'UI 预览产物'), '产物内容已渲染')

  /* 全程渲染层零报错 */
  check(rendererErrors.length === 0, '全程渲染层无报错', JSON.stringify(rendererErrors.slice(0, 3)))
  if (evalRetries) console.log(`  · evaluate 竞态重试 ${evalRetries} 次（renderer 忙时的正常现象）`)
}

// 全局看门狗：任何一步卡住（等待选择器 / 模型服务 / 面板加载）都以失败退出，verify 不能永远挂着
const GLOBAL_TIMEOUT_MS = 240_000
const watchdog = setTimeout(() => {
  console.error(`\nUI E2E 超时：${GLOBAL_TIMEOUT_MS / 1000}s 内没有结束，按失败处理`)
  console.error(`数据目录（可复看会话）：${home}`)
  app.exit(1)
}, GLOBAL_TIMEOUT_MS)
watchdog.unref?.()

app.whenReady().then(async () => {
  try {
    await run()
    clearTimeout(watchdog)
    // 通过就清掉本次的临时目录；仍被占用的部分留给下一次 smoke 的残留清理
    let cleaned = false
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      cleaned = true
    } catch {
      /* 留到下次 */
    }
    console.log(`\nUI E2E passed · ${passed} 项 · ${cleaned ? '临时目录已清理' : `数据目录 ${home}`}`)
  } catch (err) {
    console.error(`\nUI E2E failed: ${err.message}`)
    try {
      const dump = await win.webContents.executeJavaScript(`({
        hasStart: Boolean(document.querySelector('.btn-primary')),
        hasComposer: Boolean(document.querySelector('.composer')),
        hasTextarea: Boolean(document.querySelector('textarea')),
        toast: document.querySelector('.toast')?.textContent ?? '',
        skeleton: document.querySelector('.empty-state')?.textContent?.slice(0, 80) ?? '',
        panel: document.querySelector('.side-panel')?.querySelector('.menu-title, .panel-tab.active')?.textContent ?? null,
        chips: [...document.querySelectorAll('.panel-tab')].map((c) => c.textContent.trim()).slice(0, 6),
        menuPage: Boolean(document.querySelector('.panel-menu-page')),
        actionCards: document.querySelectorAll('.panel-action-card').length,
        menuHtml: document.querySelector('.panel-menu-page')?.innerHTML?.slice(0, 200) ?? null,
        termInput: Boolean(document.querySelector('.term-hidden-input')),
        termOutCount: document.querySelectorAll('.term-out').length,
        termWrap: Boolean(document.querySelector('.term-wrap')),
        panelPaneCount: document.querySelectorAll('.panel-pane').length,
        paneSlots: [...document.querySelectorAll('.pane-slot')].map((el) => el.className).slice(0, 5),
        sideChildren: [...(document.querySelector('.side-panel')?.children ?? [])].map((el) => el.className).slice(0, 8),
        errors: ${J(rendererErrors.slice(0, 3))},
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
