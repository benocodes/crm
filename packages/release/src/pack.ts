// The build output ([[OPS210]] D2, [[OPS784]] P5): six npm tarballs, the Deploy button's template tarball and one SHA256SUMS in `dist`, from the staged directories. Nothing is published.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

/** Packs the staged template directory into `dist/vibase-template-<version>.tgz` (every file of it at the archive root, so a new template file flows through); returns the path. */
export function packTemplate(templateDir: string, dist: string, version: string): string {
  if (!existsSync(join(templateDir, 'package.json'))) throw new Error(`${templateDir} is not a staged template`)
  mkdirSync(dist, { recursive: true })
  const out = join(dist, `vibase-template-${version}.tgz`)
  execFileSync('tar', ['-czf', out, '-C', templateDir, '.'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  return out
}

/** `npm pack` each directory into `dist` (npm's own names for the scoped packages), drop every other tarball, pack `templateDir` too when given, and write `SHA256SUMS` over all of them in `sha256sum` format. */
export function packRelease(o: {
  clientDir: string
  serverDir: string
  sdkDir: string
  automationDir: string
  connectorDir: string
  sandboxDir: string
  dist: string
  version: string
  templateDir?: string
}): {
  client: string
  server: string
  sdk: string
  automation: string
  connector: string
  sandbox: string
  template?: string
  sums: string
} {
  mkdirSync(o.dist, { recursive: true })
  for (const f of readdirSync(o.dist)) if (f.endsWith('.tgz') || f === 'SHA256SUMS') rmSync(join(o.dist, f))
  for (const dir of [o.clientDir, o.serverDir, o.sdkDir, o.automationDir, o.connectorDir, o.sandboxDir])
    execFileSync('npm', ['pack', '--pack-destination', o.dist, '--ignore-scripts', '--silent'], {
      cwd: dir,
      stdio: ['ignore', 'ignore', 'inherit'],
    })
  const client = join(o.dist, `vibase-cli-${o.version}.tgz`)
  const server = join(o.dist, `vibase-server-d1-${o.version}.tgz`)
  const sdk = join(o.dist, `vibase-sdk-${o.version}.tgz`)
  const automation = join(o.dist, `vibase-automation-${o.version}.tgz`)
  const connector = join(o.dist, `vibase-connector-${o.version}.tgz`)
  const sandbox = join(o.dist, `vibase-connector-sandbox-${o.version}.tgz`)
  for (const t of [client, server, sdk, automation, connector, sandbox])
    if (!existsSync(t)) throw new Error(`npm pack did not produce ${t}`)
  const template = o.templateDir ? packTemplate(o.templateDir, o.dist, o.version) : undefined
  const sums = join(o.dist, 'SHA256SUMS')
  const all = template
    ? [client, server, sdk, automation, connector, sandbox, template]
    : [client, server, sdk, automation, connector, sandbox]
  writeFileSync(sums, all.map((t) => `${sha(t)}  ${t.slice(o.dist.length + 1)}`).join('\n') + '\n')
  return { client, server, sdk, automation, connector, sandbox, ...(template ? { template } : {}), sums }
}

/** Every disagreement between `SHA256SUMS` and the tarballs beside it: `<file> (mismatch|missing|extra)`; empty means the sums are right and complete. */
export function verifySums(dist: string): string[] {
  const listed = new Map<string, string>()
  for (const line of readFileSync(join(dist, 'SHA256SUMS'), 'utf8').split('\n')) {
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line)
    if (m) listed.set(m[2]!, m[1]!)
  }
  const problems: string[] = []
  for (const [name, hash] of listed) {
    if (!existsSync(join(dist, name))) problems.push(`${name} (missing)`)
    else if (sha(join(dist, name)) !== hash) problems.push(`${name} (mismatch)`)
  }
  for (const f of readdirSync(dist)) if (f.endsWith('.tgz') && !listed.has(f)) problems.push(`${f} (extra)`)
  return problems
}
