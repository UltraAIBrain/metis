import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { logger } from './logger'

/**
 * 短临界区跨进程锁：用 mkdir 的原子性占锁，配合进程内同步等待。
 * 只用于毫秒级文件读改写；不要包住网络请求或长时间任务。
 */
const SLEEP = new Int32Array(new SharedArrayBuffer(4))

/** 锁目录内的持有者令牌文件：内容为 `{pid}:{token}`，释放锁前比对，防止误删被「陈旧锁接管」流程重建的新锁 */
const TOKEN_FILE = 'owner.token'

/** 已告警过释放失败的锁路径：残留锁每次写入都会重试，日志只留一次 */
const releaseWarned = new Set<string>()

/** 读锁目录里的持有者记录；目录/令牌不存在或格式不认识时返回 null */
function readOwner(lockPath: string): { pid: number; raw: string } | null {
  try {
    const raw = readFileSync(join(lockPath, TOKEN_FILE), 'utf8').trim()
    const pid = Number(raw.split(':')[0])
    return Number.isInteger(pid) && pid > 0 ? { pid, raw } : null
  } catch {
    return null
  }
}

/**
 * 持有者进程是否还活着（signal 0 只探活，不投递信号）。
 * ESRCH = 进程已不存在；EPERM = 进程存在但无权发信号，视为存活；其余错误保守视为存活。
 */
function isOwnerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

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
  // 随机令牌：占锁成功后与 pid 一起写入锁目录；释放时目录里的令牌若已不是本进程的，
  // 说明锁目录被「陈旧锁接管」清走重建过（本进程已被顶掉），绝不能再 rmSync。
  const token = randomBytes(16).toString('hex')
  const ownerRecord = `${process.pid}:${token}`

  for (;;) {
    try {
      mkdirSync(lockPath)
      // 占锁后立即写入持有者记录；写失败（锁目录刚被接管清走，ENOENT）走下面的等待重试
      writeFileSync(join(lockPath, TOKEN_FILE), ownerRecord)
      break
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EEXIST' && code !== 'ENOENT') throw err
      try {
        const st = statSync(lockPath)
        const owner = readOwner(lockPath)
        // 先按 pid 探活：持有者进程已消失（崩溃/被杀，或释放时 rm 遇 EPERM 留下的残骸）
        // 就立即接管，不必等 mtime 满 staleMs——否则接下来 30s 内所有写都会失败。
        if (owner && !isOwnerAlive(owner.pid)) {
          // 快速复核一次持有者记录：读与删之间锁可能已被他人接管重建，不能删别人的活锁
          const again = readOwner(lockPath)
          if (again === null || again.raw !== owner.raw) continue
          rmSync(lockPath, { recursive: true, force: true })
          continue
        }
        // 持有者仍存活时绝不抢锁（可能只是进程被挂起/断点，抢了会双写）；
        // 只有「锁目录里没有可识别 pid」（崩溃在 mkdir 与写持有者记录之间）才用 mtime 兜底。
        if (!owner && Date.now() - st.mtimeMs > staleMs) {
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
    // 释放前比对持有者记录：目录里已不是本次持有（锁易主）就不删除，
    // 避免把新持有者的锁清掉；锁目录已被外部清理时读不到记录，同样无需处理。
    if (readOwner(lockPath)?.raw === ownerRecord) {
      try {
        rmSync(lockPath, { recursive: true, force: true })
      } catch (err) {
        // Windows 上杀软/索引器可能短暂占用目录导致 EPERM：残留锁会让下一次写多等一轮，
        // 不能静默吞掉（后续写会按 pid 探活立即接管）。同一路径只告警一次，避免刷日志。
        if (!releaseWarned.has(lockPath)) {
          releaseWarned.add(lockPath)
          logger.warn('file_lock.release_failed', {
            lock: lockPath,
            code: (err as NodeJS.ErrnoException).code ?? (err as Error)?.name ?? 'Error'
          })
        }
      }
    }
  }
}
