// The two pure parts of `prepare-release.mjs` ([[OPS693]] D8): the release version the three fixed-group packages share, and the publish lines (the SDK first, then the server, then the CLI).
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const PACKAGES = [
  ['@vibase/cli', 'packages/cli'],
  ['@vibase/server-d1', 'packages/server-d1'],
  ['@vibase/sdk', 'packages/sdk'],
]

/** The version of `@vibase/cli`, `@vibase/server-d1` and `@vibase/sdk` under `root`; throws an Error naming all three and their versions when they differ. */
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

/** The `npm publish` lines in the order a person runs them: the SDK has no dependency on the others, then the server, then the CLI. */
export function publishLines(version) {
  return [
    `npm publish vibase-sdk-${version}.tgz --access public`,
    `npm publish vibase-server-d1-${version}.tgz --access public`,
    `npm publish vibase-cli-${version}.tgz --access public`,
  ]
}

/** The last instruction `prepare-release` prints, after the npm publish lines: the template repository is updated only once the version is on npm ([[OPS784]], #935). */
export function templateLines(version) {
  return [
    `Last, only after all three npm publishes above have succeeded, update the Deploy to Cloudflare template (benocodes/deploy-vibase-to-cloudflare):`,
    `  pnpm release:build && pnpm publish-template ${version}   (add --dry-run to see the diff first)`,
    `Do it after the publish, never before: the template pins @vibase/server-d1@${version}, and until npm has it every button install fails.`,
  ]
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
