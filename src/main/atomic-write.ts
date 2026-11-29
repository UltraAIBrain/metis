import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

/**
 * Windows 上杀毒软件/索引服务会瞬时占用目标文件，rename 抛 EPERM/EBUSY/EACCES；
 * 短退避重试（最多 5 次、总约 250ms）通常就能等到占用释放。
 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 100]

/** 同步休眠：写路径都是同步代码（常在文件锁内），用 Atomics.wait 阻塞当前线程 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** rename 遇瞬时占用时退避重试；其他错误或重试耗尽时原样上抛 */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (!RENAME_RETRY_CODES.has(code) || attempt >= RENAME_RETRY_DELAYS_MS.length) throw err
      sleepSync(RENAME_RETRY_DELAYS_MS[attempt])
    }
  }
}

/**
 * 同目录临时文件 + rename 的原子写。临时名带 pid 与随机串，
 * 避免桌面端和 CLI 共用数据目录时互相覆盖对方的临时文件。
 */
export function atomicWriteFile(file: string, content: string | Buffer): void {
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  let mode: number | undefined
  try {
    mode = statSync(file).mode
  } catch {
    /* 新文件使用默认权限 */
  }
  const tmp = join(dir, `.${basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  let fd: number | null = null
  try {
    fd = openSync(tmp, 'wx', mode ?? 0o666)
    writeFileSync(fd, content)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameWithRetry(tmp, file)
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* 已关闭 */
      }
    }
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* 清理失败不覆盖原始错误 */
    }
    throw err
  }
  if (process.platform !== 'win32') {
    // POSIX：rename 成功后 best-effort fsync 父目录，确保目录项落盘（部分平台不支持目录 fsync，失败忽略）
    try {
      const dirFd = openSync(dir, 'r')
      try {
        fsyncSync(dirFd)
      } finally {
        closeSync(dirFd)
      }
    } catch {
      /* 忽略 */
    }
  }
}
