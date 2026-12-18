// Test helper: builds `@vibase/connector` into a temp directory and stages the package, once per suite.
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConnector } from './connector-build.js'
import { listFiles } from './manifest.js'
import { stageConnector } from './stage.js'
import { readReleaseVersion } from './version.js'

const REPO = fileURLToPath(new URL('../../..', import.meta.url))

export async function connectorBuildFixture() {
  const root = mkdtempSync(join(tmpdir(), 'chn1066-build-'))
  await buildConnector({ outDir: root })
  const version = readReleaseVersion(REPO)
  const staged = join(root, 'staged')
  stageConnector({
    outDir: staged,
    version,
    license: readFileSync(join(REPO, 'LICENSE'), 'utf8'),
    connectorReadme: readFileSync(join(REPO, 'packages', 'connector', 'README.md'), 'utf8'),
    connectorDistDir: join(root, 'dist'),
  })
  return {
    root,
    staged,
    version,
    files: listFiles(root)
      .filter((f) => f.startsWith('dist/'))
      .sort(),
  }
}
