// Test helper: a small valid source set for `stageRelease`, in a fresh temp directory.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256, type ManifestInput } from './manifest.js'
import type { StageInput } from './stage.js'

export const BASE_SOURCE = `{
  // comment
  "name": "vb",
  "main": "src/worker.ts",
  "compatibility_date": "2026-07-30",
  "compatibility_flags": ["nodejs_compat", "global_fetch_strictly_public"],
  "d1_databases": [
    { "binding": "DB", "database_name": "vb-crm", "database_id": "00000000-0000-0000-0000-000000000000", "migrations_dir": "../storage-d1/migrations" },
    { "binding": "CONTROL_DB", "database_name": "vb-control", "database_id": "00000000-0000-0000-0000-000000000001", "migrations_dir": "../storage-d1/control-migrations" }
  ],
  "assets": { "directory": "./dist/assets", "binding": "ASSETS", "run_worker_first": ["/", "/app", "/app/*", "/assets/*"] },
  "triggers": { "crons": ["*/15 * * * *"] },
  "vars": { "AUTH_PROVIDER": "" },
  "env": { "prod": { "name": "vb-prod", "d1_databases": [{ "binding": "DB", "database_name": "p", "database_id": "11111111-2222-3333-4444-555555555555" }] } }
}`

/** The runtime dependencies of the fixture package ([[DX961]]), as `readRuntimeDependencies` would read them. */
export const RUNTIME_DEPENDENCIES: Record<string, string> = {
  'cross-spawn': '7.0.6',
  'validate-npm-package-name': '7.0.2',
}

export function sources(): Omit<StageInput, 'outDir'> & { root: string } {
  const root = mkdtempSync(join(tmpdir(), 'ops210-src-'))
  mkdirSync(join(root, 'migrations'), { recursive: true })
  mkdirSync(join(root, 'control-migrations'), { recursive: true })
  writeFileSync(join(root, 'vibase.js'), '#!/usr/bin/env node\nconsole.log(1)\n')
  writeFileSync(join(root, 'server.js'), '#!/usr/bin/env node\nconsole.log(2)\n')
  // [[CORE543]] P7: the built Worker imports the schema module by this exact name (a deploy attaches it as a Text module).
  writeFileSync(
    join(root, 'core.js'),
    [
      'import schemaFile from "./vibase.schema.json";',
      'const createInstanceWorker = (connectors) => ({ connectors, schemaFile });',
      'class GmailSyncWorkflow {}',
      'class JobWorkflow {}',
      'const connectorWorkflow = (connector, key) => class {};',
      'var core_default = createInstanceWorker([]);',
      'export { GmailSyncWorkflow, JobWorkflow, connectorWorkflow, createInstanceWorker, core_default as default };',
      '',
    ].join('\n'),
  )
  // [[CORE542]] D26: the schema file's JSON Schema, shipped beside the Worker.
  writeFileSync(join(root, 'vibase.schema.schema.json'), '{"type":"object"}\n')
  // [[UI246]] D2: the auth pages' build output (`ui/` of the assets directory): index, bundle and stylesheet.
  mkdirSync(join(root, 'ui-assets'), { recursive: true })
  writeFileSync(join(root, 'ui-assets', 'index.html'), '<html></html>')
  writeFileSync(join(root, 'ui-assets', 'app.js'), 'y')
  writeFileSync(join(root, 'ui-assets', 'ui.css'), 'z')
  // [[UI460]] D6: the workspace app's build output (`app/` of the assets directory): index, bundle and stylesheet.
  mkdirSync(join(root, 'app-assets'), { recursive: true })
  writeFileSync(join(root, 'app-assets', 'index.html'), '<html></html>')
  writeFileSync(join(root, 'app-assets', 'app.js'), 'a')
  writeFileSync(join(root, 'app-assets', 'app.css'), 'b')
  // [[DX958]] D3: the repository's skills folder: two skills (one with a reference file) and the README the package must not carry.
  mkdirSync(join(root, 'skills', 'alpha', 'references'), { recursive: true })
  mkdirSync(join(root, 'skills', 'beta'), { recursive: true })
  writeFileSync(join(root, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: a\n---\n# alpha\n')
  writeFileSync(join(root, 'skills', 'alpha', 'references', 'more.md'), 'more\n')
  writeFileSync(join(root, 'skills', 'beta', 'SKILL.md'), '---\nname: beta\ndescription: b\n---\n# beta\n')
  writeFileSync(join(root, 'skills', 'README.md'), '# skills\n')
  const mig = [
    ['0001_a.sql', 'create table a(id integer);\n'],
    ['0002_b.sql', 'create table b(id integer);\n'],
  ] as const
  for (const [n, t] of mig) writeFileSync(join(root, 'migrations', n), t)
  const ctl = [
    ['0001_c.sql', 'create table c1(id integer);\n'],
    ['0002_d.sql', 'create table c2(id integer);\n'],
  ] as const
  for (const [n, t] of ctl) writeFileSync(join(root, 'control-migrations', n), t)
  return {
    root,
    version: '0.1.0',
    commit: 'abc1234',
    builtAt: '2026-11-13T00:00:00.000Z',
    wranglerVersion: '4.149.0',
    runtimeDependencies: RUNTIME_DEPENDENCIES,
    compatibilityDate: '2026-07-30',
    node: '>=22',
    cliJs: join(root, 'vibase.js'),
    serverJs: join(root, 'server.js'),
    workerEntry: join(root, 'core.js'),
    schemaFileJson: join(root, 'vibase.schema.schema.json'),
    assetsUiDir: join(root, 'ui-assets'),
    assetsAppDir: join(root, 'app-assets'),
    skillsDir: join(root, 'skills'),
    migrationsDir: join(root, 'migrations'),
    controlMigrationsDir: join(root, 'control-migrations'),
    baseConfigText: BASE_SOURCE,
    license: 'LICENSE text\n',
    clientReadme: '# @vibase/cli\n',
    serverReadme: '# @vibase/server-d1\n',
    migrations: mig.map(([name, t]) => ({ name, sha256: sha256(t) })),
    controlMigrations: ctl.map(([name, t]) => ({ name, sha256: sha256(t) })),
  }
}
/** [[OPS693]] D2: a small valid built SDK (`dist/` with an `index` and a `client` module, each with its declaration file) plus the README and licence text `stageSdk` takes. */
export function sdkSources(): {
  root: string
  version: string
  license: string
  sdkReadme: string
  sdkDistDir: string
} {
  const root = mkdtempSync(join(tmpdir(), 'ops693-src-'))
  const dist = join(root, 'dist')
  mkdirSync(dist, { recursive: true })
  writeFileSync(join(dist, 'index.js'), "export { createClient } from './client.js'\n")
  writeFileSync(join(dist, 'index.d.ts'), "export { createClient } from './client.js'\n")
  writeFileSync(join(dist, 'client.js'), 'export const createClient = () => ({})\n')
  writeFileSync(join(dist, 'client.d.ts'), 'export declare const createClient: () => object\n')
  return {
    root,
    version: '0.1.0',
    license: 'LICENSE text\n',
    sdkReadme: '# @vibase/sdk\n\nnpm install @vibase/sdk\n',
    sdkDistDir: dist,
  }
}
/** [[DX991]] D13: a small valid built automation package (`dist/` with an `index` and a `define` module, each with its declaration file, importing the two runtime modules and the SDK) plus the README and licence text `stageAutomation` takes. */
export function automationSources(): {
  root: string
  version: string
  license: string
  automationReadme: string
  automationDistDir: string
} {
  const root = mkdtempSync(join(tmpdir(), 'dx991-src-'))
  const dist = join(root, 'dist')
  mkdirSync(dist, { recursive: true })
  writeFileSync(join(dist, 'index.js'), "export { defineAutomation } from './define.js'\n")
  writeFileSync(join(dist, 'index.d.ts'), "export { defineAutomation } from './define.js'\n")
  writeFileSync(
    join(dist, 'define.js'),
    "import { createClient } from '@vibase/sdk'\nimport { NonRetryableError } from 'cloudflare:workflows'\nimport { WorkflowEntrypoint } from 'cloudflare:workers'\nexport const defineAutomation = (c) => ({ c, createClient, NonRetryableError, WorkflowEntrypoint })\n",
  )
  writeFileSync(
    join(dist, 'define.d.ts'),
    "import type { Client } from '@vibase/sdk'\nexport declare const defineAutomation: (c: object) => { client: Client }\n",
  )
  return {
    root,
    version: '0.1.0',
    license: 'LICENSE text\n',
    automationReadme: '# @vibase/automation\n\nnpm install @vibase/automation @vibase/sdk\n',
    automationDistDir: dist,
  }
}
/** [[CHN1066]] D4: a small valid built connector kit (`dist/` with an `index` and a `define` module, each with its declaration file, importing only its own files) plus the README and licence text `stageConnector` takes. */
export function connectorSources(): {
  root: string
  version: string
  license: string
  connectorReadme: string
  connectorDistDir: string
} {
  const root = mkdtempSync(join(tmpdir(), 'chn1066-src-'))
  const dist = join(root, 'dist')
  mkdirSync(dist, { recursive: true })
  writeFileSync(join(dist, 'index.js'), "export { defineConnector } from './define.js'\n")
  writeFileSync(join(dist, 'index.d.ts'), "export { defineConnector } from './define.js'\n")
  writeFileSync(
    join(dist, 'define.js'),
    "export const defineConnector = (c) => Object.freeze({ ...c, kind: 'vibase.connector', version: 1 })\n",
  )
  writeFileSync(join(dist, 'define.d.ts'), 'export declare const defineConnector: (c: object) => object\n')
  return {
    root,
    version: '0.1.0',
    license: 'LICENSE text\n',
    connectorReadme: '# @vibase/connector\n\nnpm install @vibase/connector\n',
    connectorDistDir: dist,
  }
}
/** [[CHN1071]] D4, D6: a small valid built sandbox (`dist/index.js` and its declaration, importing the kit), plus the README and licence text `stageSandbox` takes. */
export function sandboxSources(): {
  root: string
  version: string
  license: string
  sandboxReadme: string
  sandboxDistDir: string
} {
  const root = mkdtempSync(join(tmpdir(), 'chn1071-src-'))
  const dist = join(root, 'dist')
  mkdirSync(dist, { recursive: true })
  writeFileSync(
    join(dist, 'index.js'),
    "import { defineConnector, defineProvider } from '@vibase/connector'\nexport default defineConnector({ id: 'sandbox', provider: defineProvider({ id: 'sandbox' }), channels: ['email'], capabilities: ['capture', 'send'], connect: () => undefined })\n",
  )
  writeFileSync(join(dist, 'index.d.ts'), 'declare const sandbox: object\nexport default sandbox\n')
  return {
    root,
    version: '0.1.0',
    license: 'LICENSE text\n',
    sandboxReadme: '# @vibase/connector-sandbox\n\nnpm install @vibase/connector-sandbox\n',
    sandboxDistDir: dist,
  }
}
export type { ManifestInput }
