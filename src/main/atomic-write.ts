import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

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
    renameSync(tmp, file)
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
}
