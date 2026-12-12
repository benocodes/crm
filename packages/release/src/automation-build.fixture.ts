// Test helper: builds the SDK and `@vibase/automation` into a temp directory and stages the package, once per suite.
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildAutomation } from './automation-build.js'
import { listFiles } from './manifest.js'
import { buildSdk } from './sdk-build.js'
import { stageAutomation } from './stage.js'
import { readReleaseVersion } from './version.js'

const REPO = fileURLToPath(new URL('../../..', import.meta.url))

export async function automationBuildFixture() {
  const root = mkdtempSync(join(tmpdir(), 'dx991-build-'))
  const sdkBuild = join(root, 'sdk-build')
  await buildSdk({ outDir: sdkBuild })
  await buildAutomation({ outDir: root, sdkDistDir: join(sdkBuild, 'dist') })
  const version = readReleaseVersion(REPO)
  const staged = join(root, 'staged')
  stageAutomation({
    outDir: staged,
    version,
    license: readFileSync(join(REPO, 'LICENSE'), 'utf8'),
    automationReadme: readFileSync(join(REPO, 'packages', 'automation', 'README.md'), 'utf8'),
    automationDistDir: join(root, 'dist'),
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
