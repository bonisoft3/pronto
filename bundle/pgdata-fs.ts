// The workerd WASM has pgl_step and no Emscripten NODEFS. Its public
// BaseFilesystem mounts the release directory without buffering the archive.
import { BaseFilesystem, ERRNO_CODES, type FsStats } from '@electric-sql/pglite/basefs'
import * as fs from 'node:fs'
import * as path from 'node:path'

function disk<T>(operation: () => T): T {
  try { return operation() }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code && Object.hasOwn(ERRNO_CODES, code)) {
      throw Object.assign(new Error(String(error), { cause: error }), { code: ERRNO_CODES[code as keyof typeof ERRNO_CODES] })
    }
    throw new Error('pgdata filesystem operation failed', { cause: error })
  }
}

function stats(s: fs.Stats): FsStats {
  return { ...s, atime: s.atimeMs, mtime: s.mtimeMs, ctime: s.ctimeMs }
}

export class PgdataFilesystem extends BaseFilesystem {
  constructor(private root: string) { super() }
  private at(name: string) { return path.join(this.root, path.posix.resolve('/', name)) }
  chmod(p: string, mode: number) { disk(() => fs.chmodSync(this.at(p), mode & 0o7777)) }
  close(fd: number) { disk(() => fs.closeSync(fd)) }
  fstat(fd: number) { return disk(() => stats(fs.fstatSync(fd))) }
  lstat(p: string) { return disk(() => stats(fs.lstatSync(this.at(p)))) }
  mkdir(p: string, options?: { mode?: number; recursive?: boolean }) {
    disk(() => fs.mkdirSync(this.at(p), { ...options, mode: options?.mode && options.mode & 0o7777 }))
  }
  open(p: string, flags = 'r+', mode?: number) { return disk(() => fs.openSync(this.at(p), flags, mode)) }
  readdir(p: string) { return disk(() => ['.', '..', ...fs.readdirSync(this.at(p))]) }
  read(fd: number, buffer: Uint8Array, offset: number, length: number, position: number) {
    return disk(() => fs.readSync(fd, buffer, offset, length, position))
  }
  rename(src: string, dst: string) { disk(() => fs.renameSync(this.at(src), this.at(dst))) }
  rmdir(p: string) { disk(() => fs.rmdirSync(this.at(p))) }
  truncate(p: string, len: number) { disk(() => fs.truncateSync(this.at(p), len)) }
  unlink(p: string) { disk(() => fs.unlinkSync(this.at(p))) }
  utimes(p: string, atime: number, mtime: number) { disk(() => fs.utimesSync(this.at(p), new Date(atime), new Date(mtime))) }
  writeFile(p: string, data: string | Uint8Array, options?: { mode?: number }) {
    disk(() => fs.writeFileSync(this.at(p), data, { ...options, mode: options?.mode && options.mode & 0o7777 }))
  }
  write(fd: number, source: Uint8Array | ArrayBuffer, offset: number, length: number, position: number) {
    const buffer = source instanceof Uint8Array ? source : new Uint8Array(source)
    return disk(() => fs.writeSync(fd, buffer, offset, length, position))
  }
}
