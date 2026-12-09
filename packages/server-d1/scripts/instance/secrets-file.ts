// Creating a machine secrets file ([[OPS494]] D4): exclusively, at mode 600.
import * as fs from 'node:fs'
import { dirname } from 'node:path'
import { InstanceRefusal } from './types.js'

/** The file ops `createSecretsFile` uses; a test swaps one to make a write fail. */
export type FileOps = Pick<
  typeof fs,
  'mkdirSync' | 'openSync' | 'writeSync' | 'fchmodSync' | 'closeSync' | 'unlinkSync'
>

/** Creates the file exclusively at mode 600 (its parent, when missing, at 700). A write that fails part-way removes the file; a file that exists is never opened for writing. */
export function createSecretsFile(path: string, text: string, ops: FileOps = fs, command = 'init'): void {
  ops.mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  let fd: number
  try {
    fd = ops.openSync(path, 'wx', 0o600)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST')
      throw new InstanceRefusal(`${path} already exists: edit it instead (${command} never overwrites a file)`)
    throw e
  }
  try {
    ops.fchmodSync(fd, 0o600)
    ops.writeSync(fd, text)
  } catch (e) {
    try {
      ops.closeSync(fd)
    } catch {}
    try {
      ops.unlinkSync(path)
    } catch {}
    throw e
  }
  ops.closeSync(fd)
}
