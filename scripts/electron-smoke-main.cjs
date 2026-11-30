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
const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = require('node:fs')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const home = mkdtempSync(join(tmpdir(), 'metis-electron-smoke-'))
process.env.METIS_HOME = home
process.env.METIS_LOG_LEVEL = 'error'
app.setPath('userData', join(home, 'user-data'))
app.commandLine.appendSwitch('disable-gpu')

/**
 * 造一个带 Markdown 样本消息的会话夹具，验证渲染层：
 * 直接写 sessions/*.jsonl + *.meta.json，格式与 SessionStore 完全一致。
 */
function seedMarkdownSession() {
  mkdirSync(join(home, 'sessions'), { recursive: true })
  const now = Date.now()
  const md = [
    '## 渲染自检',
    '',
    '正文带 **粗体**、*斜体*、~~删除线~~、`行内代码` 与 [链接](https://example.com)。',
    'snake_case_name 不应被斜体吃掉。',
    '',
    '- 项目一',
    '  - 嵌套项',
    '- 项目二',
    '',
    '1. 第一',
    '2. 第二',
    '',
    '> 引用一行',
    '',
    '| 列A | 列B |',
    '| :-- | :-: |',
    '| a | b |',
    '',
    '```ts',
    'const x: number = 1',
    '```',
    '',
    '---'
  ].join('\n')

  const user = { role: 'user', id: 'u1', ts: now - 5000, text: '渲染自检' }
  const assistant = {
    role: 'assistant',
    id: 'a1',
    ts: now - 4000,
    model: 'smoke-model',
    provider: 'openai',
    stopReason: 'stop',
    usage: { input: 10, output: 5 },
    blocks: [{ type: 'text', text: md }]
  }

  const entries = [user, assistant].map((message, i) => ({
    type: 'message',
    id: message.id,
    parentId: i === 0 ? null : [user][i - 1].id,
    ts: message.ts,
    message
  }))

  writeFileSync(
    join(home, 'sessions', 's_mdfixture.jsonl'),
    entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    'utf8'
  )
  writeFileSync(
    join(home, 'sessions', 's_mdfixture.meta.json'),
    JSON.stringify(
      {
        id: 's_mdfixture',
        title: '渲染自检会话',
        cwd: '',
        createdAt: now - 6000,
        updatedAt: now - 4000,
        leafId: 'a1',
        entryCount: 2,
        profileId: undefined,
        model: 'smoke-model'
      },
      null,
      2
    ),
    'utf8'
  )
  writeFileSync(join(home, 'sessions', 's_otherfixture.jsonl'), '', 'utf8')
  writeFileSync(join(home, 'sessions', 's_otherfixture.meta.json'), JSON.stringify({
    id: 's_otherfixture', title: '另一回归会话', cwd: '', createdAt: now - 8000,
    updatedAt: now - 7000, leafId: null, entryCount: 0, model: 'smoke-model'
  }), 'utf8')
  seedNavigatorSession(now)
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    version: 2,
    lastCwd: '',
    activeProfileId: 'mock',
    profiles: [{
      id: 'mock', label: 'Mock', protocol: 'openai',
      baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'smoke-model' }]
    }],
    model: 'smoke-model',
    temperature: 0.2,
    maxTokens: 0,
    shell: 'auto',
    thinking: 'high'
  }, null, 2), 'utf8')
  writeFileSync(join(home, 'rogue.html'), '<!doctype html><html><body>rogue frame</body></html>', 'utf8')
  mkdirSync(join(home, 'workspace'), { recursive: true })
}

/** 右侧消息导航夹具：三条用户消息 + 足够长的回复，确保初始位于底部且可回跳。 */
function seedNavigatorSession(now) {
  const messages = []
  for (let i = 1; i <= 3; i++) {
    messages.push({
      role: 'user',
      id: `u-nav-${i}`,
      ts: now - 10000 + i * 100,
      text: `第${['一', '二', '三'][i - 1]}个问题`
    })
    messages.push({
      role: 'assistant',
      id: `a-nav-${i}`,
      ts: now - 10000 + i * 100 + 10,
      model: 'smoke-model',
      provider: 'openai',
      stopReason: 'stop',
      usage: { input: 20, output: 30 },
      blocks: [{
        type: 'text',
        text: `第${['一', '二', '三'][i - 1]}个回答\n\n${'导航预览内容用于验证右侧消息轨道。'.repeat(18)}`
      }]
    })
  }
  const entries = messages.map((message, index) => ({
    type: 'message',
    id: message.id,
    parentId: index === 0 ? null : messages[index - 1].id,
    ts: message.ts,
    message
  }))
  writeFileSync(
    join(home, 'sessions', 's_navfixture.jsonl'),
    entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
    'utf8'
  )
  writeFileSync(
    join(home, 'sessions', 's_navfixture.meta.json'),
    JSON.stringify({
      id: 's_navfixture',
      title: '导航回归会话',
      cwd: '',
      createdAt: now - 10000,
      updatedAt: now - 9000,
      leafId: messages[messages.length - 1].id,
      entryCount: messages.length,
      model: 'smoke-model'
    }, null, 2),
    'utf8'
  )
}

const rendererErrors = []
let finished = false

function fail(error) {
  if (finished) return
  finished = true
  console.error(`Electron smoke failed: ${error instanceof Error ? error.stack : String(error)}`)
  if (rendererErrors.length) {
    console.error(`渲染层错误（${rendererErrors.length}）：`)
    for (const e of rendererErrors.slice(0, 6)) console.error(`  · ${e}`)
  }
  app.exit(1)
}

process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)

app.on('browser-window-created', (_event, win) => {
  const contents = win.webContents
  contents.on('console-message', (_event, level, message) => {
    if (level === 3) rendererErrors.push(message)
  })
  contents.on('preload-error', (_event, path, error) => {
    rendererErrors.push(`${path}: ${String(error)}`)
  })
  contents.on('render-process-gone', (_event, details) => {
    rendererErrors.push(`renderer gone: ${details.reason}`)
  })
  contents.on('did-fail-load', (_event, code, description) => {
    rendererErrors.push(`load failed ${code}: ${description}`)
  })
})

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(read, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await read()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await delay(50)
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ''}`)
}

function check(condition, message) {
  if (!condition) throw new Error(message)
}

/** Test-only IPC fixtures exercise the built renderer without exposing production internals. */
async function rendererRegressions(win) {
  const evaluate = (source) => win.webContents.executeJavaScript(source)
  const click = async (selector, text) => {
    await evaluate(`(() => {
      const node = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find(el => ${text === undefined ? 'true' : `el.textContent.includes(${JSON.stringify(text)})`})
      if (!node) throw new Error('Missing test element: ' + ${JSON.stringify(selector)})
      node.click()
    })()`)
  }
  const input = async (selector, value) => {
    await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)})
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
  }
  const visible = (selector, text) => waitFor(() => evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    return Boolean(el && el.textContent.includes(${JSON.stringify(text)}))
  })()`), `${selector}: ${text}`)
  const selectSession = async (title) => {
    await click('.session-row', title)
    await visible('.topbar-title', title)
  }
  const replace = (channel, handler) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, handler)
  }

  // 原生目录选择在自动测试里固定到夹具目录；项目创建/持久化仍走真实 IPC。
  replace('dialog:pick-dir', () => join(home, 'workspace'))

  // 面板默认收起（按需打开）：面板回归前先展开
  await evaluate(`(() => {
    if (!document.querySelector('.side-panel')) {
      document.querySelector('.topbar-right button[aria-label="功能面板"]')?.click()
    }
    return Boolean(document.querySelector('.side-panel'))
  })()`)
  await waitFor(() => evaluate("Boolean(document.querySelector('.side-panel'))"), '功能面板展开')
  /** 面板按会话归属：切到没开过面板的会话它就收起了，需要时再展开 */
  const openPanel = async () => {
    if (await evaluate("Boolean(document.querySelector('.side-panel'))")) return
    await evaluate(`(() => { document.querySelector('.topbar-right button[aria-label="功能面板"]')?.click() })()`)
    await waitFor(() => evaluate("Boolean(document.querySelector('.side-panel'))"), '功能面板展开')
  }

  // 右侧消息导航：用户消息计数、悬停预览、点击回跳到对应轮次。
  await selectSession('导航回归会话')
  await waitFor(
    () => evaluate("document.querySelectorAll('.msg-nav-hit').length === 3"),
    'message navigator marks'
  )
  await waitFor(
    () => evaluate("document.querySelector('.messages').scrollTop > 100"),
    'navigator fixture scrolled to bottom'
  )
  await evaluate(`(() => {
    const hit = document.querySelectorAll('.msg-nav-hit')[1]
    hit.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  })()`)
  await visible('.msg-nav-popover-title', '第二个问题')
  await visible('.msg-nav-popover-text', '第二个回答')
  await click('.msg-nav-hit')
  await waitFor(
    () => evaluate("document.querySelector('.messages').scrollTop < 40"),
    'navigator click jump'
  )

  // 重复“新建项目”必须拿到新的内存草稿，不能把上一项目的输入带过去。
  await selectSession('渲染自检会话')
  await click('.project-head-add')
  await visible('.project-name', 'workspace')
  await input('.composer textarea', '旧草稿不能带到新项目')
  await click('.project-head-add')
  await waitFor(
    () => evaluate("document.querySelector('.composer textarea').value === ''"),
    'new draft input reset'
  )
  await selectSession('渲染自检会话')

  // 草稿发送中切到已有会话：目标会话的草稿与发送按钮不能被草稿会话污染。
  await selectSession('另一回归会话')
  await input('.composer textarea', 'B 的草稿')
  await selectSession('渲染自检会话')
  let releaseNew
  let newStarted = false
  const createdView = (id) => ({
    id,
    title: '',
    cwd: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    leafId: null,
    messages: [],
    branch: {}
  })
  replace('session:new', () => {
    newStarted = true
    return new Promise((resolve) => {
      releaseNew = () => resolve(createdView('s_createddraft'))
    })
  })
  const sent = []
  replace('chat:send', (_event, id, text) => { sent.push({ id, text }); return { queued: false } })
  await click('.project-head-add')
  await waitFor(
    () => evaluate("document.querySelector('.project-row.active .project-name')?.textContent.includes('workspace')"),
    'project draft active'
  )
  await input('.composer textarea', 'A 正在发送')
  await click('.btn-send')
  await waitFor(() => newStarted, 'draft session creation started')
  await selectSession('另一回归会话')
  await waitFor(
    () => evaluate("document.querySelector('.composer textarea').value === 'B 的草稿'"),
    'target draft restored during in-flight draft creation'
  )
  releaseNew()
  await delay(120)
  check(
    await evaluate("document.querySelector('.composer textarea').value === 'B 的草稿' && !document.querySelector('.btn-send').disabled"),
    'in-flight draft send overwrote target session draft or kept send disabled'
  )
  await selectSession('渲染自检会话')
  sent.length = 0

  // A delayed @ reference must never send A's text or attachment to session B.
  let releaseRead
  let readStarted = false
  replace('fs:search', () => [])
  replace('fs:read', async () => {
    readStarted = true
    return new Promise((resolve) => { releaseRead = resolve })
  })
  await input('.composer textarea', '读取 @fixture.txt')
  await click('.btn-send')
  await waitFor(() => readStarted, '@ reference read started')
  await selectSession('另一回归会话')
  releaseRead({ name: 'fixture.txt', text: 'private to A' })
  await visible('.toast', '会话已切换')
  check(sent.length === 0, 'message was sent to a different session during @ reference resolution')
  await selectSession('渲染自检会话')
  await waitFor(() => evaluate("document.querySelector('.composer textarea').value === '读取 @fixture.txt'"), 'original draft retained')

  // Concurrent questions queue; cancellation removes only its own question and resets answer draft.
  const emit = (event) => win.webContents.send('agent:event', event)
  emit({ type: 'ask_question', sessionId: 's_mdfixture', callId: 'q-one', question: '第一条问题', options: ['甲', '乙'] })
  emit({ type: 'ask_question', sessionId: 's_otherfixture', callId: 'q-two', question: '第二条问题', options: ['丙', '丁'] })
  await visible('.ask-question', '第一条问题')
  await click('.ask-other-btn')
  await input('.ask-other-row input', '第一问草稿')
  emit({ type: 'ask_closed', sessionId: 's_mdfixture', callId: 'q-one' })
  await visible('.ask-question', '第二条问题')
  check(await evaluate("!document.querySelector('.ask-other-row input')"), 'answer draft leaked into next question')
  emit({ type: 'run_end', sessionId: 's_otherfixture', status: 'aborted', at: Date.now() })
  await waitFor(() => evaluate("!document.querySelector('.ask-dialog')"), 'ended run question removed')

  // A late answer response must not close a newer question.
  let releaseAnswer
  replace('ask:answer', () => new Promise((resolve) => { releaseAnswer = resolve }))
  emit({ type: 'ask_question', sessionId: 's_mdfixture', callId: 'q-three', question: '第三条问题', options: ['甲', '乙'] })
  await visible('.ask-question', '第三条问题')
  await click('.ask-option')
  await waitFor(() => releaseAnswer, 'answer submitted')
  emit({ type: 'ask_closed', sessionId: 's_mdfixture', callId: 'q-three' })
  emit({ type: 'ask_question', sessionId: 's_otherfixture', callId: 'q-four', question: '第四条问题', options: ['丙', '丁'] })
  await visible('.ask-question', '第四条问题')
  releaseAnswer(true)
  await delay(80)
  await visible('.ask-question', '第四条问题')
  emit({ type: 'ask_closed', sessionId: 's_otherfixture', callId: 'q-four' })
  await waitFor(() => evaluate("!document.querySelector('.ask-dialog')"), 'last question removed')

  // 提问卡片：焦点必须在选项上（留在输入框里 Enter 会发送、Esc 会中止任务）；Esc 只按「没有回答」回填
  let escChoice = null
  let abortedByEsc = false
  replace('ask:answer', (_event, _callId, choice) => {
    escChoice = choice
    return true
  })
  replace('chat:abort', () => {
    abortedByEsc = true
    return true
  })
  emit({ type: 'ask_question', sessionId: 's_mdfixture', callId: 'q-esc', question: 'Esc 测试', options: ['甲', '乙'] })
  await visible('.ask-question', 'Esc 测试')
  await delay(80)
  check(
    await evaluate("document.activeElement?.classList.contains('ask-option') === true"),
    'ask dialog focused the first option'
  )
  // 「其他…」输入框里按 Esc 只是收起输入框：之后焦点必须回到按钮上，
  // 掉到 body 的话卡片就收不到后续按键（再按 Esc 关不掉、Tab 也圈不住）
  await click('.ask-other-btn')
  await delay(80)
  check(await evaluate("document.activeElement === document.querySelector('.ask-other-row input')"), 'free-text input took focus')
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
  await delay(80)
  check(
    await evaluate("document.activeElement === document.querySelector('.ask-other-btn')"),
    'collapsing the free-text input returns focus to the other button'
  )
  check(escChoice === null, `Escape inside the input should only collapse it, got answer ${escChoice}`)
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
  await delay(100)
  check(escChoice === -1, `Escape on the ask card should answer -1, got ${escChoice}`)
  check(!abortedByEsc, 'Escape on the ask card must not abort the run')
  emit({ type: 'ask_closed', sessionId: 's_mdfixture', callId: 'q-esc' })
  await waitFor(() => evaluate("!document.querySelector('.ask-dialog')"), 'esc question removed')

  // Resolve file B before A and ensure the selected file retains B's diff.
  const diffs = new Map()
  let releaseDirectory
  replace('fs:list', (_event, _id, rel) => rel
    ? new Promise((resolve) => { releaseDirectory = resolve })
    : [{ name: 'A.txt', kind: 'file', size: 1 }, { name: 'B.txt', kind: 'file', size: 1 }, { name: 'slow', kind: 'dir', size: 0 }])
  replace('workspace:diff', (_event, _id, file) => new Promise((resolve) => { diffs.set(file, resolve) }))
  await openPanel()
  await click('.panel-action-card', '查看工作空间')
  await visible('.pane-tree', 'A.txt')
  await click('.tree-row', 'A.txt')
  await waitFor(() => diffs.has('A.txt'), 'A diff requested')
  // 默认打开的是预览页签：diff 内容在「变更」页签下渲染
  await click('.pane-seg-btn', '变更')
  await click('.tree-row', 'B.txt')
  await waitFor(() => diffs.has('B.txt'), 'B diff requested')
  diffs.get('B.txt')('@@ -1 +1 @@\n-old\n+B-result')
  await visible('.pane-file', 'B-result')
  diffs.get('A.txt')('@@ -1 +1 @@\n-old\n+A-result')
  await delay(80)
  check(await evaluate("document.querySelector('.pane-file').textContent.includes('B-result') && !document.querySelector('.pane-file').textContent.includes('A-result')"), 'late A diff replaced B diff')
  await click('.tree-row', 'slow')
  await waitFor(() => releaseDirectory, 'slow directory requested')
  await selectSession('另一回归会话')
  // 面板按会话归属：这条会话还没开过面板，展开后进工作空间（旧会话的迟到目录响应不能串进来）
  await openPanel()
  await click('.panel-action-card', '查看工作空间')
  await visible('.pane-tree', 'A.txt')
  releaseDirectory([{ name: 'stale-child.txt', kind: 'file', size: 1 }])
  await delay(80)
  check(await evaluate("!document.querySelector('.pane-tree').textContent.includes('stale-child.txt')"), 'old directory leaked into another session')

  // A loopback page makes real guest navigations observable without external network access.
  const requests = []
  const server = createServer((req, res) => {
    requests.push(req.url)
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<!doctype html><title>Browser regression</title><p>Local test page</p>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const base = `http://127.0.0.1:${server.address().port}`
    await click('.panel-tab-add')
    await click('.panel-action-card', '打开浏览器')
    await input('.pane-url', `${base}/one`)
    const enterAddress = () => evaluate("document.querySelector('.pane-url').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))")
    await enterAddress()
    await waitFor(() => requests.includes('/one'), 'initial browser navigation')
    await waitFor(() => evaluate(`document.querySelector('webview')?.getURL() === ${JSON.stringify(`${base}/one`)}`), 'initial guest URL')
    await input('.pane-url', `${base}/two`)
    await delay(150)
    check(!requests.includes('/two'), 'editing address navigated the guest before Enter')
    check(await evaluate(`document.querySelector('webview').getURL() === ${JSON.stringify(`${base}/one`)}`), 'guest URL changed before Enter')
    await enterAddress()
    await waitFor(() => requests.includes('/two'), 'committed browser navigation')
    check(requests.filter((url) => url === '/two').length === 1, 'committed address navigated twice')
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  // 失败的回复成为叶子时才给「重试这一步」；点击走 chat:retry（回退一格重新生成，不新增消息）
  await selectSession('渲染自检会话')
  const retryCalls = []
  replace('chat:retry', (_event, id) => {
    retryCalls.push(id)
    return { id, title: '渲染自检会话', cwd: '', createdAt: 0, updatedAt: 0, leafId: null, messages: [], branch: {} }
  })
  emit({
    type: 'assistant_end',
    sessionId: 's_mdfixture',
    message: {
      role: 'assistant',
      id: 'err-fixture',
      ts: Date.now(),
      blocks: [],
      model: 'mock-model',
      provider: 'openai',
      stopReason: 'error',
      error: '请求失败\n\n连接 127.0.0.1:59321 被拒绝（ECONNREFUSED，0.0s）'
    }
  })
  await visible('.msg-error', 'ECONNREFUSED')
  await visible('.retry-btn', '重试这一步')
  await click('.retry-btn')
  await waitFor(() => retryCalls.length === 1, 'retry requested')
  check(retryCalls[0] === 's_mdfixture', 'retry dispatched to the active session')

  console.log('Renderer regressions passed · message navigator + draft isolation + @ reference switch + ask lifecycle + file request races + browser address commit + retry step')
}

async function run() {
  await app.whenReady()
  seedMarkdownSession()
  require('../out/main/index.js')

  const win = await waitFor(() => BrowserWindow.getAllWindows()[0], 'main window')
  const prefs = win.webContents.getLastWebPreferences()
  check(prefs.contextIsolation === true, 'contextIsolation is not enabled')
  check(prefs.nodeIntegration === false, 'nodeIntegration is enabled')
  check(prefs.sandbox === true, 'renderer sandbox is not enabled')

  const result = await waitFor(async () => {
    if (win.webContents.isLoading()) return null
    return win.webContents.executeJavaScript(`(async () => {
      if (!window.metis || !document.querySelector('#root')?.children.length) return null
      const bootstrap = await window.metis.bootstrap()
      const created = await window.metis.newSession()
      const sessions = await window.metis.listSessions()
      return {
        platform: bootstrap.platform,
        dataDir: bootstrap.dataDir,
        createdId: created.id,
        listed: sessions.some((item) => item.id === created.id),
        title: document.title
      }
    })()`)
  }, 'renderer, preload and IPC')

  check(result.platform === process.platform, 'bootstrap returned the wrong platform')
  check(result.dataDir === home, `unexpected data directory: ${result.dataDir}`)
  check(/^s_[a-z0-9]+$/i.test(result.createdId), `invalid created session id: ${result.createdId}`)
  check(result.listed, 'created session was not returned by session:list')
  check(result.title === 'Metis', `unexpected document title: ${result.title}`)
  check(rendererErrors.length === 0, `renderer errors: ${rendererErrors.join(' | ')}`)

  /* ---- UI 断言：右键菜单 + Markdown 渲染（点开夹具会话） ---- */
  const ui = await waitFor(async () =>
    win.webContents.executeJavaScript(`(async () => {
      // 切到夹具会话：模拟点击侧栏行
      const row = [...document.querySelectorAll('.session-title')].find(t => t.textContent.includes('渲染自检会话'))
      if (!row) return { step: 'row-not-found' }
      row.closest('.session-row').click()
      await new Promise(r => setTimeout(r, 400))

      // 右键菜单
      const box = row.closest('.session-row').getBoundingClientRect()
      row.closest('.session-row').dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, clientX: box.left + 40, clientY: box.top + 14
      }))
      await new Promise(r => setTimeout(r, 250))
      const menuBtns = [...document.querySelectorAll('.session-menu button')].map(b => b.textContent.trim())
      document.dispatchEvent(new MouseEvent('mousedown'))
      await new Promise(r => setTimeout(r, 150))

      // Markdown 结构
      const md = document.querySelector('.md')
      return {
        step: 'ok',
        menuBtns,
        h2: md?.querySelectorAll('h2').length ?? 0,
        ul: md?.querySelectorAll('ul').length ?? 0,
        // 嵌套列表是平铺 li + marginLeft；depth=0 也会渲染成 '0px'，按数值过滤
        nestedLi: [...(md?.querySelectorAll('ul li') ?? [])].filter(li => parseInt(li.style.marginLeft) > 0).length,
        ol: md?.querySelectorAll('ol').length ?? 0,
        quote: md?.querySelectorAll('blockquote').length ?? 0,
        table: md?.querySelectorAll('table').length ?? 0,
        codeBlock: md?.querySelectorAll('pre code').length ?? 0,
        hr: md?.querySelectorAll('hr').length ?? 0,
        strong: md?.querySelectorAll('strong').length ?? 0,
        em: md?.querySelectorAll('em').length ?? 0,
        del: md?.querySelectorAll('del').length ?? 0,
        link: md?.querySelectorAll('a[href="https://example.com"]').length ?? 0,
        snakeIntact: md?.textContent.includes('snake_case_name') ?? false,
        title: document.querySelector('.topbar-title')?.textContent ?? ''
      }
    })()`), 'sidebar context menu and markdown rendering', 15000)

  check(ui.step === 'ok', `UI probe failed at step: ${ui.step}`)
  const menuLabels = ui.menuBtns.join(',')
  check(menuLabels.includes('重命名任务'), `context menu missing rename: ${menuLabels}`)
  check(menuLabels.includes('从资源管理器中打开'), `context menu missing reveal: ${menuLabels}`)
  check(menuLabels.includes('置顶任务'), `context menu missing pin: ${menuLabels}`)
  check(menuLabels.includes('删除会话'), `context menu missing delete: ${menuLabels}`)
  check(ui.h2 === 1, `markdown h2 count: ${ui.h2}`)
  check(ui.ul === 1 && ui.nestedLi === 1, `markdown list structure: ul=${ui.ul} nested=${ui.nestedLi}`)
  check(ui.ol === 1, `markdown ol count: ${ui.ol}`)
  check(ui.quote === 1, `markdown blockquote count: ${ui.quote}`)
  check(ui.table === 1, `markdown table count: ${ui.table}`)
  check(ui.codeBlock === 1, `markdown code block count: ${ui.codeBlock}`)
  check(ui.hr === 1, `markdown hr count: ${ui.hr}`)
  check(ui.strong === 1, `markdown strong count: ${ui.strong}`)
  check(ui.em === 1, `markdown em count: ${ui.em}`)
  check(ui.del === 1, `markdown del count: ${ui.del}`)
  check(ui.link === 1, `markdown link count: ${ui.link}`)
  check(ui.snakeIntact, 'snake_case_name was mangled by italic parsing')

  await rendererRegressions(win)

  // 即使另一个窗口拿到了同一份 preload，也不能调用主窗口的特权 IPC。
  const rogue = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: join(__dirname, '../out/preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  try {
    await rogue.loadFile(join(home, 'rogue.html'))
    const denied = await rogue.webContents.executeJavaScript(`(async () => {
      try {
        await window.metis.bootstrap()
        return false
      } catch (err) {
        return String(err).includes('拒绝')
      }
    })()`)
    check(denied, 'untrusted BrowserWindow was allowed to invoke privileged IPC')
  } finally {
    rogue.destroy()
  }

  check(rendererErrors.length === 0, `renderer errors: ${rendererErrors.join(' | ')}`)

  finished = true
  // 通过就清掉本次的临时目录；user-data 仍被占用时删不全，剩下的留给下一次 smoke 的残留清理
  let cleaned = false
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    cleaned = true
  } catch {
    /* 留到下次 */
  }
  console.log(
    `Electron smoke passed · window + sandbox + preload + IPC isolation + context menu + markdown · ${cleaned ? '临时目录已清理' : home}`
  )
  app.quit()
}

const watchdog = setTimeout(() => fail(new Error('Global Electron smoke timeout')), 45000)
watchdog.unref()
app.on('will-quit', () => clearTimeout(watchdog))
run().catch(fail)
