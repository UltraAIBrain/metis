import { mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 短临界区跨进程锁：用 mkdir 的原子性占锁，配合进程内同步等待。
 * 只用于毫秒级文件读改写；不要包住网络请求或长时间任务。
 */
const SLEEP = new Int32Array(new SharedArrayBuffer(4))

export interface FileLockOptions {
  timeoutMs?: number
  staleMs?: number
}

export function withFileLock<T>(lockPath: string, fn: () => T, opts: FileLockOptions = {}): T {
  // 主线程同步自旋：等太久会冻结 Electron 的全部 IPC/渲染事件。
  // 1500ms 覆盖正常的毫秒级读改写；超时错误提示另一端可能正在写。
  const timeoutMs = opts.timeoutMs ?? 1_500
  const staleMs = opts.staleMs ?? 30_000
  mkdirSync(dirname(lockPath), { recursive: true })
  const started = Date.now()

  for (;;) {
    try {
      mkdirSync(lockPath)
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      try {
        const st = statSync(lockPath)
        if (Date.now() - st.mtimeMs > staleMs) {
          // 双重确认：等待 50ms 后再查一次 mtime——避免两个等待者都看到旧锁、
          // 后到者把先到者刚建的新锁删掉（双持锁）
          const mtimeMs = st.mtimeMs
          Atomics.wait(SLEEP, 0, 0, 50)
          const re = statSync(lockPath)
          if (re.mtimeMs === mtimeMs) {
            rmSync(lockPath, { recursive: true, force: true })
            continue
          }
        }
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw statErr
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`等待文件锁超时：${lockPath}（另一端（桌面/CLI）可能正在写同一文件）`)
      }
      Atomics.wait(SLEEP, 0, 0, 20)
    }
  }

  try {
    return fn()
  } finally {
    try {
      rmSync(lockPath, { recursive: true, force: true })
    } catch {
      /* 锁目录已被外部清理 */
    }
  }
}
