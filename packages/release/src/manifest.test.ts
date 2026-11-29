import { mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CONTROL_MIGRATIONS, MIGRATIONS } from '@vibase/storage-d1'
import { sources } from './fixtures.js'
import { listFiles, readRelease } from './manifest.js'
import { stageServer } from './stage.js'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function stage() {
  const s = sources()
  const outDir = mkdtempSync(join(tmpdir(), 'ops210-out-'))
  dirs.push(s.root, outDir)
  const manifest = stageServer({ ...s, outDir })
  return { outDir, manifest, s }
}

describe('D4 release.json', () => {
  it('has every field', () => {
    const { outDir, manifest, s } = stage()
    expect(Object.keys(manifest).sort()).toEqual([
      'built_at',
      'commit',
      'compatibility_date',
      'control_migrations',
      'migrations',
      'name',
      'node',
      'version',
      'wrangler',
    ])
    expect(manifest).toMatchObject({
      name: '@vibase/server-d1',
      version: '0.1.0',
      commit: 'abc1234',
      wrangler: '4.149.0',
      compatibility_date: '2026-07-30',
      node: '>=22',
    })
    expect(JSON.parse(readFileSync(join(outDir, 'release.json'), 'utf8'))).toEqual(manifest)
    expect(manifest.migrations).toEqual(s.migrations)
  })
  it('migrations equal the CORE61 manifest with correct hashes (the real files)', () => {
    const dir = new URL('../../storage-d1/migrations/', import.meta.url).pathname
    const s = sources()
    dirs.push(s.root)
    const outDir = mkdtempSync(join(tmpdir(), 'ops210-out-'))
    dirs.push(outDir)
    const m = stageServer({ ...s, outDir, migrationsDir: dir, migrations: MIGRATIONS })
    expect(m.migrations).toEqual(MIGRATIONS)
  })
})

describe('readRelease', () => {
  it('reads the staged release.json', () => {
    const { outDir, manifest } = stage()
    expect(readRelease(outDir)).toEqual(manifest)
  })
  it('is null for a directory with no release.json', () => {
    const { outDir } = stage()
    unlinkSync(join(outDir, 'release.json'))
    expect(readRelease(outDir)).toBeNull()
  })
})

describe('OPS260 D14: the control migrations are shipped and listed like the CRM ones', () => {
  it('release.json lists them with their hashes, and the files are shipped', () => {
    const { outDir, manifest, s } = stage()
    expect(manifest.control_migrations).toEqual(s.controlMigrations)
    expect(listFiles(outDir)).toEqual(
      expect.arrayContaining(['control-migrations/0001_c.sql', 'control-migrations/0002_d.sql']),
    )
  })
  it('the real control directory ships under its manifest (the files CONTROL_MIGRATIONS names)', () => {
    const dir = new URL('../../storage-d1/control-migrations/', import.meta.url).pathname
    const s = sources()
    dirs.push(s.root)
    const outDir = mkdtempSync(join(tmpdir(), 'ops260-out-'))
    dirs.push(outDir)
    const m = stageServer({ ...s, outDir, controlMigrationsDir: dir, controlMigrations: CONTROL_MIGRATIONS })
    expect(m.control_migrations).toEqual(CONTROL_MIGRATIONS)
  })
})
