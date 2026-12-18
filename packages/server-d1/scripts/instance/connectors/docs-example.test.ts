// CHN1072 group 7 (D25): the reader accepts the guide's example connector file as it stands.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { realDeps } from '../main.js'
import { readConnectors } from './reader.js'

const SERVER = fileURLToPath(new URL('../../..', import.meta.url))
const KIT = fileURLToPath(new URL('../../../../connector', import.meta.url))
const EXAMPLE = fileURLToPath(new URL('../../../../docs/examples/helpdesk.ts', import.meta.url))
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('the guide’s example connector', () => {
  it('is accepted by the reader, with its Workflow and its tick', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chn1072-example-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
    mkdirSync(join(dir, 'node_modules', '@vibase'), { recursive: true })
    symlinkSync(KIT, join(dir, 'node_modules', '@vibase', 'connector'), 'dir')
    mkdirSync(join(dir, 'connectors'))
    copyFileSync(EXAMPLE, join(dir, 'connectors', 'helpdesk.ts'))
    const deps = {
      ...realDeps(
        { stdout: () => {}, stderr: () => {}, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
        SERVER,
      ),
      cwd: dir,
    }
    const read = readConnectors(deps, dir)
    expect(read.problems).toEqual([])
    expect(read.connectors[0]).toMatchObject({
      id: 'helpdesk',
      workflows: [{ key: 'backfill' }],
      tick: { every_minutes: 15 },
    })
  }, 60_000)
})
