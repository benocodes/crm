// The sandbox steps of `release:check` ([[CHN1071]] D4, D6): the `@vibase/connector-sandbox` tarball is extracted, scanned and laid out, installed WITH the kit tarball (its one dependency, at the same version) into its own
// empty directory outside the repo, and loaded in Node from a consumer. Its composition into the instance Worker, and its run in workerd, are the check's composed-deploy steps (`scripts/check.ts`).
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sh } from './check-lib.js'
import { ReleaseRefusal } from './errors.js'
import { assertNoForbidden } from './forbidden.js'
import { assertSandboxLayout } from './layout.js'

/** The installed set must be exactly the kit and the sandbox (dot entries, npm's own, are ignored); empty means nothing else was pulled in. */
export function sandboxInstalledProblems(modulesDir: string): string[] {
  const out: string[] = []
  const top = existsSync(modulesDir) ? readdirSync(modulesDir).filter((n) => !n.startsWith('.')) : []
  for (const n of top) {
    if (n !== '@vibase')
      out.push(`the install holds the package ${n}, expected only @vibase/connector and @vibase/connector-sandbox`)
    else
      for (const s of readdirSync(join(modulesDir, n)))
        if (s !== 'connector' && s !== 'connector-sandbox')
          out.push(
            `the install holds the package @vibase/${s}, expected only @vibase/connector and @vibase/connector-sandbox`,
          )
  }
  for (const want of ['connector', 'connector-sandbox'])
    if (!existsSync(join(modulesDir, '@vibase', want))) out.push(`the install does not hold @vibase/${want}`)
  return out
}

const RUNTIME_CONSUMER = `import sandbox from '@vibase/connector-sandbox'
const sent = []
const host = { capture: async (id, messages) => { sent.push([id, messages]); return { captured: messages.length, existing: 0, skipped: 0 } } }
await sandbox.inject({ connection_id: 'c', from: { address: 'a@b.test' }, to: ['o@s.test'], subject: 's', text: 't', occurred_at: '2026-12-01T10:00:00.000Z' }, host)
const out = {
  kind: sandbox.kind,
  id: sandbox.id,
  provider: sandbox.provider.id,
  channels: sandbox.channels.join(),
  capabilities: sandbox.capabilities.join(),
  injected: sent.length === 1 && sent[0][1][0].external_id.endsWith('@sandbox.invalid'),
  connected: (await sandbox.connect({ address: 'Ann@Example.test', capabilities: ['capture'] })).account_id,
}
console.log(JSON.stringify(out))
`

export function checkSandboxTarball(o: {
  tarball: string
  connectorTarball: string
  root: string
  version: string
  databaseIds: string[]
  log: (line: string) => void
}): void {
  const { root, version, log } = o
  const mkdir = (name: string) => {
    const d = join(root, name)
    mkdirSync(d)
    return d
  }
  const extract = mkdir('extract-sandbox')
  sh('tar', ['-xzf', o.tarball, '-C', extract], root)
  const pkgDir = join(extract, 'package')
  assertNoForbidden(pkgDir, { databaseIds: o.databaseIds })
  assertSandboxLayout(pkgDir, version)
  log(
    `sandbox tarball ok: @vibase/connector-sandbox ${version}, ${readdirSync(pkgDir).length} top-level entries, imports only its own files and the kit`,
  )

  const dir = mkdir('install-sandbox')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'vibase-check-sandbox', private: true }))
  sh(
    'npm',
    ['install', '--prefer-offline', '--no-audit', '--no-fund', '--no-progress', o.tarball, o.connectorTarball],
    dir,
  )
  const problems = sandboxInstalledProblems(join(dir, 'node_modules'))
  if (problems.length > 0) throw new ReleaseRefusal(`the sandbox install is not as expected: ${problems.join('; ')}`)
  log('sandbox installed with the kit (node_modules: @vibase/connector and @vibase/connector-sandbox only)')

  writeFileSync(join(dir, 'consumer.mjs'), RUNTIME_CONSUMER)
  let ran: Record<string, unknown>
  try {
    ran = JSON.parse(sh('node', ['consumer.mjs'], dir).trim().split('\n').at(-1)!)
  } catch (e) {
    const stderr = String((e as { stderr?: unknown }).stderr ?? '')
    const cause =
      stderr.split('\n').find((l) => /Error/.test(l)) ?? (e instanceof Error ? e.message.split('\n')[0] : String(e))
    throw new ReleaseRefusal(`the installed @vibase/connector-sandbox did not load and run from a consumer: ${cause}`)
  }
  if (
    ran.kind !== 'vibase.connector' ||
    ran.id !== 'sandbox' ||
    ran.provider !== 'sandbox' ||
    ran.channels !== 'email' ||
    ran.capabilities !== 'capture,send' ||
    ran.injected !== true ||
    ran.connected !== 'ann@example.test'
  )
    throw new ReleaseRefusal(
      `the installed @vibase/connector-sandbox did not behave as D23 says: ${JSON.stringify(ran)}`,
    )
  log(
    'sandbox runtime: id sandbox, provider sandbox, email, capture and send; inject captures one message at sandbox.invalid; connect lower-cases the address',
  )
}
