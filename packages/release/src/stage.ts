// The staged package directory: the cycle-1 layout of [[OPS210]] D3, with its `package.json` and `release.json`.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'jsonc-parser'
import { ReleaseRefusal } from './errors.js'
import { buildReleaseManifest, listFiles, type ReleaseManifest } from './manifest.js'

export interface StageInput {
  outDir: string
  version: string
  commit: string
  builtAt: string
  wranglerVersion: string
  /** `readRuntimeDependencies`'s answer: published beside wrangler ([[DX961]]). */
  runtimeDependencies: Record<string, string>
  compatibilityDate: string
  node: string
  /** The bundled client CLI, shipped as `cli/vibase.js` of `@vibase/cli`. */
  cliJs: string
  /** The bundled `vibase-server` program, shipped as `cli/server.js` of `@vibase/server-d1` ([[OPS240]] D21). */
  serverJs: string
  /** The built Worker entry, copied to `worker/core.js` (the source map and README of wrangler's outdir are not shipped). */
  workerEntry: string
  /** the schema file's JSON Schema ([[CORE542]] D26), copied to `worker/vibase.schema.schema.json` beside the Worker. */
  schemaFileJson: string
  /** The built `assets/ui/` directory of the auth pages ([[UI246]] D2): `index.html`, `app.js`, `ui.css`, copied to `assets/assets/ui/` ([[UI504]] D3: the files sit at their URL path inside the binding directory). */
  assetsUiDir: string
  /** The built `assets/app/` directory of the workspace app ([[UI460]] D6): `index.html`, `app.js`, `app.css`, copied to `assets/assets/app/`. */
  assetsAppDir: string
  /** The repository's `skills/` directory ([[DX958]] D3): each `<name>/` holding a `SKILL.md` is copied whole to `skills/<name>/` of the server package; `skills/README.md` is not. */
  skillsDir: string
  migrationsDir: string
  /** The control-plane database's compiled migrations ([[CORE259]] D4), shipped as `control-migrations/` ([[OPS260]] D14). */
  controlMigrationsDir: string
  baseConfigText: string
  license: string
  clientReadme: string
  serverReadme: string
  migrations: readonly { name: string; sha256: string }[]
  controlMigrations: readonly { name: string; sha256: string }[]
}

/** The wrangler version `@vibase/server-d1` pins, read from its `package.json` so it is never typed twice ([[OPS210]] D6). */
export function readWranglerVersion(serverD1PackageJson: string): string {
  const v = (JSON.parse(readFileSync(serverD1PackageJson, 'utf8')) as { devDependencies?: Record<string, string> })
    .devDependencies?.wrangler
  if (v === undefined || !/^\d+\.\d+\.\d+$/.test(v))
    throw new ReleaseRefusal(
      `${serverD1PackageJson} must pin wrangler to an exact version, found ${v === undefined ? 'none' : v}`,
    )
  return v
}

/** The runtime dependencies `@vibase/server-d1` has besides wrangler ([[DX961]]): `vibase-server init` installs with `cross-spawn` and names the folder's package with `validate-npm-package-name`. Their exact versions are read from the server package's `dependencies`. */
export const SERVER_RUNTIME_DEPENDENCIES = ['cross-spawn', 'validate-npm-package-name'] as const

export function readRuntimeDependencies(serverD1PackageJson: string): Record<string, string> {
  const deps =
    (JSON.parse(readFileSync(serverD1PackageJson, 'utf8')) as { dependencies?: Record<string, string> }).dependencies ??
    {}
  const out: Record<string, string> = {}
  for (const name of SERVER_RUNTIME_DEPENDENCIES) {
    const v = deps[name]
    if (v === undefined || !/^\d+\.\d+\.\d+$/.test(v))
      throw new ReleaseRefusal(
        `${serverD1PackageJson} must pin ${name} to an exact version in dependencies, found ${v === undefined ? 'none' : v}`,
      )
    out[name] = v
  }
  return out
}

const ENGINES = { node: '>=22' }
const PUBLISH_CONFIG = { access: 'public' }
const REPO_URL = 'https://github.com/vibase-ai/crm'

/** The links npm shows on a package page; `dir` is the package's folder under `packages/`. */
function packageLinks(dir: string) {
  return {
    homepage: 'https://docs.vibase.ai',
    repository: { type: 'git', url: `git+${REPO_URL}.git`, directory: `packages/${dir}` },
    bugs: { url: `${REPO_URL}/issues` },
  }
}

/** The published `package.json` of `@vibase/cli` ([[OPS210]] D3, D22): the client, with no dependencies of any kind. */
export function clientPackageJson(version: string): Record<string, unknown> {
  return {
    name: '@vibase/cli',
    version,
    description: 'The vibase command line: every operation of a vibase instance as a command.',
    license: 'MIT',
    ...packageLinks('cli'),
    type: 'module',
    bin: { vibase: 'cli/vibase.js' },
    engines: ENGINES,
    publishConfig: PUBLISH_CONFIG,
  }
}

/** The stable paths of the server package ([[OPS210]] D23 (a)): a change to one is a breaking change. */
export const SERVER_EXPORTS: Record<string, string> = {
  './core': './worker/core.js',
  './wrangler.base.jsonc': './wrangler.base.jsonc',
  './release.json': './release.json',
  './migrations/*': './migrations/*',
  './control-migrations/*': './control-migrations/*',
  './assets/*': './assets/*',
  './package.json': './package.json',
}

/** The published `package.json` of `@vibase/server-d1` ([[OPS210]] D3, D6, D22, D23 (a)): the prebuilt Worker and the `vibase-server` bin, wrangler pinned. */
export function serverPackageJson(
  version: string,
  wrangler: string,
  runtime: Record<string, string>,
): Record<string, unknown> {
  return {
    name: '@vibase/server-d1',
    version,
    description:
      'A prebuilt vibase Worker for Cloudflare D1, its migrations, workspace app and auth pages, and vibase-server: setup, status and upgrade of an instance.',
    license: 'MIT',
    ...packageLinks('server-d1'),
    type: 'module',
    bin: { 'vibase-server': 'cli/server.js' },
    engines: ENGINES,
    publishConfig: PUBLISH_CONFIG,
    // [[AGT1045]] D8: the deploy tooling runs the package's own `vibase` with a key it minted, so the CLI is installed with the server, at the release's one version.
    dependencies: { '@vibase/cli': version, ...runtime, wrangler },
    exports: SERVER_EXPORTS,
  }
}

/** The top level of the source `wrangler.jsonc` (no `env` blocks), with the three paths a build or a deploy relocates. */
export function deriveBaseConfig(
  sourceText: string,
  paths: { main: string; assetsDirectory: string; migrationsDir: string; controlMigrationsDir: string },
): Record<string, unknown> {
  const { env: _env, ...top } = parse(sourceText) as Record<string, any>
  return {
    ...top,
    main: paths.main,
    assets: { ...top.assets, directory: paths.assetsDirectory },
    d1_databases: (top.d1_databases ?? []).map((d: Record<string, unknown>) => ({
      ...d,
      migrations_dir: d.binding === 'CONTROL_DB' ? paths.controlMigrationsDir : paths.migrationsDir,
    })),
  }
}

/** [[DX958]] D3: the names of the public skills in `skillsDir`: its folders that hold a `SKILL.md`, sorted. */
export function listSkillNames(skillsDir: string): string[] {
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(skillsDir, e.name, 'SKILL.md')))
    .map((e) => e.name)
    .sort()
}

const copyInto = (dest: string, src: string) => {
  mkdirSync(join(dest, '..'), { recursive: true })
  copyFileSync(src, dest)
}

/** `@vibase/cli`: the client bundle, `package.json`, `LICENSE` and `README.md`, and nothing else ([[OPS210]] D3). No `release.json`: it deploys nothing. */
export function stageClient(i: StageInput): void {
  const out = i.outDir
  copyInto(join(out, 'cli', 'vibase.js'), i.cliJs)
  writeFileSync(join(out, 'LICENSE'), i.license)
  writeFileSync(join(out, 'README.md'), i.clientReadme)
  writeFileSync(join(out, 'package.json'), `${JSON.stringify(clientPackageJson(i.version), null, 2)}\n`)
}

/** `@vibase/server-d1`: the `vibase-server` program, the Worker, the page assets (`assets/ui/`, `assets/app/` inside the binding directory `assets/`), the migrations (CRM and control plane), the base config and `release.json` ([[OPS210]] D3, D4). */
export function stageServer(i: StageInput): ReleaseManifest {
  const out = i.outDir
  copyInto(join(out, 'cli', 'server.js'), i.serverJs)
  copyInto(join(out, 'worker', 'core.js'), i.workerEntry)
  copyInto(join(out, 'worker', 'vibase.schema.schema.json'), i.schemaFileJson)
  for (const f of readdirSync(i.assetsUiDir)) copyInto(join(out, 'assets', 'assets', 'ui', f), join(i.assetsUiDir, f))
  for (const f of readdirSync(i.assetsAppDir))
    copyInto(join(out, 'assets', 'assets', 'app', f), join(i.assetsAppDir, f))
  // [[DX958]] D3: the public skills, whole, at the path `skills sync` discovers in an installed package.
  for (const name of listSkillNames(i.skillsDir))
    for (const f of listFiles(join(i.skillsDir, name)))
      copyInto(join(out, 'skills', name, f), join(i.skillsDir, name, f))
  for (const f of readdirSync(i.migrationsDir).filter((n) => n.endsWith('.sql')))
    copyInto(join(out, 'migrations', f), join(i.migrationsDir, f))
  for (const f of readdirSync(i.controlMigrationsDir).filter((n) => n.endsWith('.sql')))
    copyInto(join(out, 'control-migrations', f), join(i.controlMigrationsDir, f))
  const base = deriveBaseConfig(i.baseConfigText, {
    main: 'worker/core.js',
    assetsDirectory: 'assets',
    migrationsDir: 'migrations',
    controlMigrationsDir: 'control-migrations',
  })
  writeFileSync(
    join(out, 'wrangler.base.jsonc'),
    `// The base Worker config of a vibase release: no instance in it. An instance deploy generates its own config from this one and the instance settings.\n${JSON.stringify(base, null, 2)}\n`,
  )
  writeFileSync(join(out, 'LICENSE'), i.license)
  writeFileSync(join(out, 'README.md'), i.serverReadme)
  writeFileSync(
    join(out, 'package.json'),
    `${JSON.stringify(serverPackageJson(i.version, i.wranglerVersion, i.runtimeDependencies), null, 2)}\n`,
  )
  const manifest = buildReleaseManifest({
    name: '@vibase/server-d1',
    version: i.version,
    commit: i.commit,
    builtAt: i.builtAt,
    wrangler: i.wranglerVersion,
    compatibilityDate: i.compatibilityDate,
    node: i.node,
    migrations: i.migrations,
    controlMigrations: i.controlMigrations,
  })
  writeFileSync(join(out, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

/** The published paths of `@vibase/sdk` ([[OPS693]] D2): the one entry and the manifest, nothing else. */
export const SDK_EXPORTS: Record<string, unknown> = {
  '.': { types: './dist/index.d.ts', default: './dist/index.js' },
  './package.json': './package.json',
}

/** The published `package.json` of `@vibase/sdk` ([[OPS693]] D2): ESM only, no side effects, no bin and no dependencies of any kind. */
export function sdkPackageJson(version: string): Record<string, unknown> {
  return {
    name: '@vibase/sdk',
    version,
    description:
      'The Vibase TypeScript client: typed methods for every operation of the REST API of a Vibase deployment.',
    license: 'MIT',
    ...packageLinks('sdk'),
    type: 'module',
    sideEffects: false,
    engines: ENGINES,
    publishConfig: PUBLISH_CONFIG,
    exports: SDK_EXPORTS,
  }
}

/** The published paths of `@vibase/automation` ([[DX991]] D13): the one entry and the manifest, as the SDK's. */
export const AUTOMATION_EXPORTS: Record<string, unknown> = {
  '.': { types: './dist/index.d.ts', default: './dist/index.js' },
  './package.json': './package.json',
}

/**
 * The published `package.json` of `@vibase/automation` ([[DX991]] D13): ESM only, no side effects, no bin, and exactly one dependency, `@vibase/sdk` at the release version
 * (the one edge the OPS262 workspace rule allows, [[DX997]] D13). `@cloudflare/workers-types` is an optional peer: an author's own project provides it, and a plain `npm install` of the package does not pull it in.
 */
export function automationPackageJson(version: string): Record<string, unknown> {
  return {
    name: '@vibase/automation',
    version,
    description:
      'Write a Vibase automation as one file: defineAutomation, the Automation base class and the typed client, for a Cloudflare Workflow that runs on Vibase events.',
    license: 'MIT',
    ...packageLinks('automation'),
    type: 'module',
    sideEffects: false,
    engines: ENGINES,
    publishConfig: PUBLISH_CONFIG,
    exports: AUTOMATION_EXPORTS,
    dependencies: { '@vibase/sdk': version },
    peerDependencies: { '@cloudflare/workers-types': '*' },
    peerDependenciesMeta: { '@cloudflare/workers-types': { optional: true } },
  }
}

export interface AutomationStageInput {
  outDir: string
  version: string
  license: string
  automationReadme: string
  /** The built `dist/` directory (`buildAutomation`'s `<outDir>/dist`), copied to `dist/`. */
  automationDistDir: string
}

/** `@vibase/automation`: `LICENSE`, `README.md`, the generated `package.json` and the built `dist/` ([[DX991]] D13). */
export function stageAutomation(i: AutomationStageInput): void {
  const out = i.outDir
  for (const f of listFiles(i.automationDistDir)) copyInto(join(out, 'dist', f), join(i.automationDistDir, f))
  writeFileSync(join(out, 'LICENSE'), i.license)
  writeFileSync(join(out, 'README.md'), i.automationReadme)
  writeFileSync(join(out, 'package.json'), `${JSON.stringify(automationPackageJson(i.version), null, 2)}\n`)
}

/** The published paths of `@vibase/connector` ([[CHN1066]] D4): the one entry and the manifest, as the automation package's. */
export const CONNECTOR_EXPORTS: Record<string, unknown> = {
  '.': { types: './dist/index.d.ts', default: './dist/index.js' },
  './package.json': './package.json',
}

/** The published `package.json` of `@vibase/connector` ([[CHN1066]] D4): ESM only, no side effects, no bin and no dependency of any kind (the kit imports nothing). */
export function connectorPackageJson(version: string): Record<string, unknown> {
  return {
    name: '@vibase/connector',
    version,
    description:
      'Write a Vibase connector: defineProvider, defineConnector, the contract types, the host interface and the claim matcher.',
    license: 'MIT',
    ...packageLinks('connector'),
    type: 'module',
    sideEffects: false,
    engines: ENGINES,
    publishConfig: PUBLISH_CONFIG,
    exports: CONNECTOR_EXPORTS,
  }
}

export interface ConnectorStageInput {
  outDir: string
  version: string
  license: string
  connectorReadme: string
  /** The built `dist/` directory (`buildConnector`'s `<outDir>/dist`), copied to `dist/`. */
  connectorDistDir: string
}

/** `@vibase/connector`: `LICENSE`, `README.md`, the generated `package.json` and the built `dist/` ([[CHN1066]] D4). */
export function stageConnector(i: ConnectorStageInput): void {
  const out = i.outDir
  for (const f of listFiles(i.connectorDistDir)) copyInto(join(out, 'dist', f), join(i.connectorDistDir, f))
  writeFileSync(join(out, 'LICENSE'), i.license)
  writeFileSync(join(out, 'README.md'), i.connectorReadme)
  writeFileSync(join(out, 'package.json'), `${JSON.stringify(connectorPackageJson(i.version), null, 2)}\n`)
}

/** The published paths of `@vibase/connector-sandbox` ([[CHN1071]] D4, D6): the one entry and the manifest, as the kit's. */
export const SANDBOX_EXPORTS: Record<string, unknown> = {
  '.': { types: './dist/index.d.ts', default: './dist/index.js' },
  './package.json': './package.json',
}

/** The published `package.json` of `@vibase/connector-sandbox` ([[CHN1071]] D4, D6): ESM only, no side effects, no bin, and one dependency: the kit at the release's own version (the deploy refuses a kit at another). */
export function sandboxPackageJson(version: string): Record<string, unknown> {
  return {
    name: '@vibase/connector-sandbox',
    version,
    description:
      'The Vibase sandbox: an email connector with no provider behind it, to try capture, sending and the agent loop on your own instance.',
    license: 'MIT',
    ...packageLinks('connector-sandbox'),
    type: 'module',
    sideEffects: false,
    engines: ENGINES,
    publishConfig: PUBLISH_CONFIG,
    dependencies: { '@vibase/connector': version },
    exports: SANDBOX_EXPORTS,
  }
}

export interface SandboxStageInput {
  outDir: string
  version: string
  license: string
  sandboxReadme: string
  /** The built `dist/` directory (`buildSandbox`'s `<outDir>/dist`), copied to `dist/`. */
  sandboxDistDir: string
}

/** `@vibase/connector-sandbox`: `LICENSE`, `README.md`, the generated `package.json` and the built `dist/` ([[CHN1071]] D4, D6). */
export function stageSandbox(i: SandboxStageInput): void {
  const out = i.outDir
  for (const f of listFiles(i.sandboxDistDir)) copyInto(join(out, 'dist', f), join(i.sandboxDistDir, f))
  writeFileSync(join(out, 'LICENSE'), i.license)
  writeFileSync(join(out, 'README.md'), i.sandboxReadme)
  writeFileSync(join(out, 'package.json'), `${JSON.stringify(sandboxPackageJson(i.version), null, 2)}\n`)
}

export interface SdkStageInput {
  outDir: string
  version: string
  license: string
  sdkReadme: string
  /** The built `dist/` directory (`buildSdk`'s `<outDir>/dist`), copied to `dist/`. */
  sdkDistDir: string
}

/** `@vibase/sdk`: `LICENSE`, `README.md`, the generated `package.json` and the built `dist/` ([[OPS693]] D2). */
export function stageSdk(i: SdkStageInput): void {
  const out = i.outDir
  for (const f of listFiles(i.sdkDistDir)) copyInto(join(out, 'dist', f), join(i.sdkDistDir, f))
  writeFileSync(join(out, 'LICENSE'), i.license)
  writeFileSync(join(out, 'README.md'), i.sdkReadme)
  writeFileSync(join(out, 'package.json'), `${JSON.stringify(sdkPackageJson(i.version), null, 2)}\n`)
}
