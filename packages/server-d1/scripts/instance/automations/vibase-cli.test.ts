// [[DX992]] D2: the real runner of the `vibase` child process: the program found on the PATH, its stdout, stderr and exit status, and a missing one said so.
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, mkTmp } from '../test-kit.js'
import { spawnVibase } from './vibase-cli.js'

afterEach(cleanup)

describe.skipIf(process.platform === 'win32')('spawnVibase', () => {
  it('runs the vibase on the PATH with the arguments, folder and environment given', () => {
    const bin = mkTmp('dx992-bin-')
    writeFileSync(join(bin, 'vibase'), '#!/bin/sh\necho "$PWD $SAY $*"\necho "a notice" >&2\nexit 1\n')
    chmodSync(join(bin, 'vibase'), 0o755)
    const cwd = mkTmp('dx992-cwd-')
    const r = spawnVibase(['agents', 'get', 'x y'], { cwd, env: { PATH: `${bin}:/usr/bin:/bin`, SAY: 'hello' } })
    expect(r.status).toBe(1)
    expect(r.stdout.trim().endsWith(`${cwd.split('/').at(-1)} hello agents get x y`)).toBe(true)
    expect(r.stderr).toBe('a notice\n')
    expect(r.missing).toBeUndefined()
  })

  it('says the program is missing', () => {
    const r = spawnVibase(['me', 'get'], { cwd: mkTmp('dx992-cwd-'), env: { PATH: mkTmp('dx992-empty-') } })
    expect(r.missing).toBe(true)
  })
})
