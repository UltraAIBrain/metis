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
  const timeoutMs = opts.timeoutMs ?? 5_000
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
          rmSync(lockPath, { recursive: true, force: true })
          continue
        }
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw statErr
      }
      if (Date.now() - started > timeoutMs) throw new Error(`等待文件锁超时：${lockPath}`)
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
