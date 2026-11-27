#!/usr/bin/env node
/**
 * Metis 终端版入口：先处理不需要内核的参数，再动态加载 REPL。
 *
 * --help / --version 只依赖命令表与格式化工具，不会构造 ConfigStore / SessionStore，
 * 也不加载 runner / MCP / 插件——这两条路径的启动时间因此只受 Node 本身限制。
 * 其余参数原样交给 ./repl 的 run()，由它完成数据目录、会话与界面的初始化。
 */
import pkg from '../../package.json'
import { helpText } from './slash'

const args = process.argv.slice(2)
const wantsHelp = args.includes('--help') || args.includes('-h')
const wantsVersion = args.includes('--version') || args.includes('-v')

if (wantsHelp) {
  process.stdout.write(
    'Metis 终端版 — 纯 Node REPL 编码代理\n\n' +
      '用法: metis [-c | -r [编号|id] | --new] [--dir <目录>] [--home <数据目录>]\n' +
      '      metis -r --all                  （跨目录挑会话）\n' +
      '      metis --print <任务> [--json] [--new] [--dir <目录>] [--home <数据目录>]\n' +
      '      metis --version\n\n' +
      '默认：在当前目录新建会话。-c/--continue 继续当前目录最近一条，-r/--resume 打开会话选择器。\n' +
      '常用操作：直接输入任务开始；输入 / 查看斜杠命令；Tab 自动补全；Ctrl+D 退出。\n' +
      '运行中：Enter 插话（下一步注入）· Alt+Enter 排队（任务结束后提交）· Ctrl+C 中止。\n' +
      '本地命令：!command 执行并交给模型；!!command 仅执行，不进入上下文。\n' +
      '无界面：--print 只输出最终回答；--json 输出 JSONL 事件流；--rpc 常驻 JSONL 控制。\n\n' +
      helpText() +
      '\n'
  )
} else if (wantsVersion) {
  process.stdout.write(`metis 终端版 v${pkg.version}\n`)
} else {
  void import('./repl')
    .then(async (repl) => {
      try {
        await repl.run(args)
      } catch (err) {
        console.error('启动失败：', err)
        repl.logger.close()
        process.exit(1)
      }
    })
    .catch((err) => {
      console.error('加载终端版失败：', err)
      process.exit(1)
    })
}
