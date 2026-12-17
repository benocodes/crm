// Test support for [[CHN1068]]: the REAL bundleable core (`src/core.ts` built by the package's own wrangler, as the release builds `worker/core.js`) in a package directory, and deps that bundle with the repo's wrangler.
// Building it takes seconds, so a suite builds it once (`beforeAll`).
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'jsonc-parser'
import { deriveBaseConfig } from '../../../release/src/stage.js'
import { realDeps } from './main.js'
import type { InstanceDeps } from './types.js'

const SERVER = fileURLToPath(new URL('../..', import.meta.url))
export const REAL_VERSION = '0.0.0-chn1068'

const quiet = { stdout: () => {}, stderr: () => {}, env: { PATH: process.env.PATH, HOME: process.env.HOME } }

/** The package directory: `worker/core.js` built from the source, and the base config's compatibility settings. */
export function buildRealCorePackage(): string {
  const dir = mkdtempSync(join(tmpdir(), 'chn1068-core-'))
  const work = join(dir, 'build')
  mkdirSync(join(work, 'assets'), { recursive: true })
  mkdirSync(join(dir, 'worker'), { recursive: true })
  const sourceText = readFileSync(join(SERVER, 'wrangler.jsonc'), 'utf8')
  const config = deriveBaseConfig(sourceText, {
    main: join(SERVER, 'src', 'core.ts'),
    assetsDirectory: join(work, 'assets'),
    migrationsDir: join(SERVER, '..', 'storage-d1', 'migrations'),
    controlMigrationsDir: join(SERVER, '..', 'storage-d1', 'control-migrations'),
  })
  writeFileSync(join(work, 'wrangler.build.jsonc'), JSON.stringify(config))
  const r = realDeps(quiet, SERVER).runWrangler(
    ['deploy', '--dry-run', '--outdir', join(work, 'out'), '-c', join(work, 'wrangler.build.jsonc')],
    {
      cwd: work,
      env: { CI: '1', WRANGLER_SEND_METRICS: 'false', PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    },
  )
  if (r.status !== 0) throw new Error(`the real core did not build: ${r.stderr.slice(-800)}`)
  cpSync(join(work, 'out', 'core.js'), join(dir, 'worker', 'core.js'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@vibase/server-d1', version: REAL_VERSION }))
  writeFileSync(
    join(dir, 'wrangler.base.jsonc'),
    JSON.stringify({
      compatibility_date: (parse(sourceText) as { compatibility_date: string }).compatibility_date,
      compatibility_flags: (parse(sourceText) as { compatibility_flags: string[] }).compatibility_flags,
    }),
  )
  return dir
}

/** Deps that run the repo's wrangler over the package at `packageDir`, in the folder `cwd`. */
export const realCoreDeps = (packageDir: string, cwd: string): InstanceDeps => ({
  ...realDeps(quiet, SERVER),
  packageDir,
  cwd,
})
