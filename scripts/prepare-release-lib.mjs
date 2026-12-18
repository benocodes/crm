// The two pure parts of `prepare-release.mjs` ([[OPS693]] D8, [[DX991]] D13): the release version the six fixed-group packages share, and the publish lines (the SDK first, then the automation helper that depends on it, then the connector kit, then the sandbox, which depends on the kit, then the CLI, then the server, which depends on the CLI).
import { createHash } from 'node:crypto'
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const PACKAGES = [
  ['@vibase/cli', 'packages/cli'],
  ['@vibase/server-d1', 'packages/server-d1'],
  ['@vibase/sdk', 'packages/sdk'],
  ['@vibase/automation', 'packages/automation'],
  ['@vibase/connector', 'packages/connector'],
  ['@vibase/connector-sandbox', 'packages/connector-sandbox'],
]

/** The version of `@vibase/cli`, `@vibase/server-d1`, `@vibase/sdk`, `@vibase/automation`, `@vibase/connector` and `@vibase/connector-sandbox` under `root`; throws an Error naming all six and their versions when they differ. */
export function releaseVersion(root = '.') {
  const found = PACKAGES.map(([name, dir]) => ({
    name,
    version: JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')).version,
  }))
  if (new Set(found.map((f) => f.version)).size > 1)
    throw new Error(`${found.map((f) => `${name(f)} ${f.version}`).join(', ')} differ`)
  return found[0].version
}
const name = (f) => f.name

/** The `npm publish` lines in the order a person runs them: the SDK has no dependency on the others, the automation helper depends on the SDK, the connector kit depends on nothing, the sandbox depends on the kit, then the CLI, then the server, which depends on the CLI ([[AGT1045]] D8). */
export function publishLines(version) {
  return [
    `npm publish vibase-sdk-${version}.tgz --access public`,
    `npm publish vibase-automation-${version}.tgz --access public`,
    `npm publish vibase-connector-${version}.tgz --access public`,
    `npm publish vibase-connector-sandbox-${version}.tgz --access public`,
    `npm publish vibase-cli-${version}.tgz --access public`,
    `npm publish vibase-server-d1-${version}.tgz --access public`,
  ]
}

/** The last instruction `prepare-release` prints, after the npm publish lines: the template repository is updated only once the version is on npm ([[OPS784]], #935). */
export function templateLines(version) {
  return [
    `Last, only after all six npm publishes above have succeeded, update the Deploy to Cloudflare template (benocodes/deploy-vibase-to-cloudflare):`,
    `  pnpm publish-template ${version}   (add --dry-run to see the diff first)`,
    `Do it after the publish, never before: the template pins @vibase/server-d1@${version}, and until npm has it every button install fails.`,
  ]
}

/** Where `prepare-release` downloads a release's assets, and where `publish-template` reads the template tarball from. */
export function releaseDir(
  version,
  root = process.env.VIBASE_RELEASES_DIR ?? join(homedir(), 'code', 'vibase-releases'),
) {
  return join(root, `vibase-v${version}`)
}

/** The template tarball's file name in a release ([[OPS784]] P5). */
export const templateTarball = (version) => `vibase-template-${version}.tgz`

/** Throws an Error unless `file` is listed in the `SHA256SUMS` beside it and its bytes match. */
export function verifyListed(dir, file) {
  const sums = join(dir, 'SHA256SUMS')
  if (!existsSync(sums)) throw new Error(`${sums} is missing`)
  const line = readFileSync(sums, 'utf8')
    .split('\n')
    .map((l) => /^([0-9a-f]{64}) {2}(\S+)$/.exec(l))
    .find((m) => m?.[2] === file)
  if (!line) throw new Error(`${file} is not listed in ${sums}`)
  if (!existsSync(join(dir, file)))
    throw new Error(`${join(dir, file)} is missing: run \`pnpm prepare-release\` or download the release`)
  if (
    createHash('sha256')
      .update(readFileSync(join(dir, file)))
      .digest('hex') !== line[1]
  )
    throw new Error(`${file} does not match SHA256SUMS`)
}

/** Throws an Error unless the template's package.json pins `@vibase/server-d1` at exactly `version`. */
export function checkTemplatePin(templateDir, version) {
  const file = join(templateDir, 'package.json')
  if (!existsSync(file)) throw new Error(`${file} is missing: run \`pnpm release:build\` first`)
  const pin = JSON.parse(readFileSync(file, 'utf8')).dependencies?.['@vibase/server-d1']
  if (pin !== version)
    throw new Error(
      `the template pins @vibase/server-d1 at ${pin ?? 'nothing'}, not ${version}: run \`pnpm release:build\` at the release tag to restage it`,
    )
}

/** Makes `repoDir` hold exactly the files of `templateDir`: everything but `.git` is removed, then every file of the template is copied in (no fixed list). */
export function replaceContents(repoDir, templateDir) {
  for (const entry of readdirSync(repoDir))
    if (entry !== '.git') rmSync(join(repoDir, entry), { recursive: true, force: true })
  for (const entry of readdirSync(templateDir))
    cpSync(join(templateDir, entry), join(repoDir, entry), { recursive: true })
}
