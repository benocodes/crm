// `pnpm release:check [<cli tarball> <server tarball> <sdk tarball> <automation tarball> <connector tarball> <sandbox tarball>]` ([[OPS210]] D8, [[OPS240]], [[OPS693]], [[OPS709]], [[DX991]] D13, [[CHN1066]] D4, [[CHN1071]] D4, D6): proves the six built packages, not the source. The tarballs default to
// `packages/release/dist/vibase-cli-<v>.tgz`, `vibase-server-d1-<v>.tgz`, `vibase-sdk-<v>.tgz`, `vibase-automation-<v>.tgz`, `vibase-connector-<v>.tgz` and `vibase-connector-sandbox-<v>.tgz`; zero or six arguments, never another count. It extracts, scans, lays out and verifies each tarball, installs each into its OWN empty temp directory
// outside the repo with `npm install` (the only network read: the public npm registry, for the server's wrangler; `--prefer-offline`, never the repo's node_modules), runs the
// installed `vibase` and `vibase-server`, runs `npm exec --package <server tarball>`, resolves every `exports` entry, applies the installed migrations (CRM and control plane, each to its own local D1) with the installed
// wrangler, and runs the installed Worker and assets in workerd (Miniflare 4, the repo's test harness). Nothing is published; no Cloudflare call or credential is involved.
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { Miniflare } from 'miniflare'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'jsonc-parser'
import { ReleaseRefusal } from '../src/errors.js'
import { assertNoForbidden, envDatabaseIds } from '../src/forbidden.js'
import {
  assertClientLayout,
  assertCommit,
  assertExportsResolve,
  assertServerLayout,
  CLIENT_MARKERS,
} from '../src/layout.js'
import { checkConfig } from '../src/check-config.js'
import { serverHelpProblems } from '../src/help-assertions.js'
import type { ReleaseManifest } from '../src/manifest.js'
import { assertStagedTemplate, stagedTemplateDir, templateProblems } from '../src/template.js'
import { readMigrationState, type D1Like } from '@vibase/storage-d1'
import { CHECK_USAGE, CheckUsageError, cleanEnv, resolveCheckArgs, sh, verifyBesideSums } from '../src/check-lib.js'
import { checkAutomationTarball } from '../src/automation-check.js'
import { checkConnectorTarball } from '../src/connector-check.js'
import { checkSandboxTarball } from '../src/sandbox-check.js'
import { checkSdkTarball } from '../src/sdk-check.js'
import { listSkillNames } from '../src/stage.js'
import { readReleaseVersion } from '../src/version.js'
import { APP_RUN_WORKER_FIRST } from '../../server-d1/src/app/paths.js'
import { OVERRIDABLE_KEYS } from '../../server-d1/scripts/instance/overrides.js'
import { withGeneratedConfig } from '../../server-d1/scripts/instance/config.js'
import { EMPTY_SCHEMA_FILE } from '../../server-d1/scripts/instance/schema-file.js'
import { deployArgs } from '../../server-d1/scripts/instance/upgrade.js'
import type { InstanceDeps } from '../../server-d1/scripts/instance/types.js'
import { prepareWorker, workerLine, type PreparedWorker } from '../../server-d1/scripts/instance/worker-build.js'
import { wranglerEnv } from './build.js'

const PKG = fileURLToPath(new URL('..', import.meta.url))

/** [[CHN1071]] D4, D6 (replacing [[CHN1068]]'s fixture connector): the one-line file an operator writes to install the released sandbox, which the composed deploy of the check holds. */
const SANDBOX_CONNECTOR = `export { default } from '@vibase/connector-sandbox'
`
const REPO = join(PKG, '..', '..')

export interface CheckResult {
  clientInstallPath: string
  serverInstallPath: string
  cliVersion: string
  serverVersion: string
  wranglerVersion: string
  health: Record<string, unknown>
}

const empty = (root: string, name: string) => {
  const d = join(root, name)
  mkdirSync(d)
  return d
}
/** `beside`: tarballs installed in the same command, which satisfy the package's own dependencies on them (the server's `@vibase/cli`, [[AGT1045]] D8; as the automation tarball installs with the SDK's). */
const npmInstall = (dir: string, tarball: string, ...beside: string[]) => {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'vibase-check', private: true }))
  sh('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund', '--no-progress', tarball, ...beside], dir)
}

export async function checkRelease(
  tarballs: { client: string; server: string; sdk: string; automation: string; connector: string; sandbox: string },
  log: (line: string) => void = console.log,
): Promise<CheckResult> {
  const clientTarball = resolve(tarballs.client)
  const serverTarball = resolve(tarballs.server)
  const sdkTarball = resolve(tarballs.sdk)
  const automationTarball = resolve(tarballs.automation)
  const connectorTarball = resolve(tarballs.connector)
  const sandboxTarball = resolve(tarballs.sandbox)
  for (const t of [clientTarball, serverTarball, sdkTarball, automationTarball, connectorTarball, sandboxTarball])
    if (!existsSync(t)) throw new ReleaseRefusal(`no such tarball: ${t}`)
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vibase-check-')))
  const inRepo = relative(REPO, root)
  if (!inRepo.startsWith('..') && !isAbsolute(inRepo))
    throw new ReleaseRefusal(`the check directory ${root} is inside the repo`)
  try {
    const databaseIds = envDatabaseIds(readFileSync(join(REPO, 'packages', 'server-d1', 'wrangler.jsonc'), 'utf8'))
    const version = readReleaseVersion(REPO)

    // 0. SHA256SUMS, when the six tarballs sit beside it (a hand-repacked copy does not).
    const sumsLine = verifyBesideSums({
      client: clientTarball,
      server: serverTarball,
      sdk: sdkTarball,
      automation: automationTarball,
      connector: connectorTarball,
      sandbox: sandboxTarball,
    })
    if (sumsLine) log(sumsLine)

    // 1. the client tarball: extract, refuse forbidden content (first: it names a planted file by kind), the exact file list and fields, no dependencies, no instance code.
    const clientExtract = empty(root, 'extract-cli')
    sh('tar', ['-xzf', clientTarball, '-C', clientExtract], root)
    const clientPkg = join(clientExtract, 'package')
    assertNoForbidden(clientPkg, { databaseIds })
    assertClientLayout(clientPkg, version)
    log(
      `client tarball ok: @vibase/cli ${version}, ${readdirSync(clientPkg).length} top-level entries, no dependencies, no instance code`,
    )

    // 2. the server tarball: the same, then release.json's version and commit agreements.
    const serverExtract = empty(root, 'extract-server')
    sh('tar', ['-xzf', serverTarball, '-C', serverExtract], root)
    const serverPkg = join(serverExtract, 'package')
    assertNoForbidden(serverPkg, { databaseIds })
    assertServerLayout(serverPkg, version, listSkillNames(join(REPO, 'skills')))
    const manifest = JSON.parse(readFileSync(join(serverPkg, 'release.json'), 'utf8')) as ReleaseManifest
    assertCommit(manifest.commit)
    log(`server tarball ok: ${manifest.name} ${manifest.version} @ ${manifest.commit}; all six packages at ${version}`)

    // 2b. the SDK tarball and its install, runtime and types ([[OPS709]] D7).
    checkSdkTarball({ tarball: sdkTarball, root, version, databaseIds, log })

    // 2b2. the automation tarball, installed with the SDK tarball ([[DX991]] D13).
    checkAutomationTarball({ tarball: automationTarball, sdkTarball, root, version, databaseIds, log })

    // 2b3. the connector kit tarball, installed alone ([[CHN1066]] D4).
    checkConnectorTarball({ tarball: connectorTarball, root, version, databaseIds, log })

    // 2b4. the sandbox tarball, installed with the kit ([[CHN1071]] D4, D6).
    checkSandboxTarball({ tarball: sandboxTarball, connectorTarball, root, version, databaseIds, log })

    // 2c. [[OPS784]] P3: the staged Deploy button template beside the server tarball, under the source's rules with the pin equal to the version.
    const templateDir = stagedTemplateDir(serverTarball)
    assertStagedTemplate(templateDir, version, {
      baseConfigText: readFileSync(join(REPO, 'packages', 'server-d1', 'wrangler.jsonc'), 'utf8'),
      emptySchemaFile: EMPTY_SCHEMA_FILE,
      overridableKeys: OVERRIDABLE_KEYS,
    })
    log(
      `template ok: ${templateDir} holds the six files, @vibase/server-d1 pinned at ${version}, scripts.deploy is vibase-server deploy`,
    )

    // 3. the client, installed alone: nothing but @vibase/cli lands, and `vibase instance` only points at the server package.
    const clientInstall = empty(root, 'install-cli')
    npmInstall(clientInstall, clientTarball)
    const modules = join(clientInstall, 'node_modules')
    const landed = readdirSync(modules).filter((n) => !n.startsWith('.'))
    const scoped = existsSync(join(modules, '@vibase')) ? readdirSync(join(modules, '@vibase')) : []
    if (landed.join() !== '@vibase' || scoped.join() !== 'cli')
      throw new ReleaseRefusal(
        `the client install holds ${[...landed, ...scoped.map((n) => `@vibase/${n}`)].join(', ')}, expected only @vibase/cli`,
      )
    assertNoForbidden(join(modules, '@vibase', 'cli'), { databaseIds })
    assertClientLayout(join(modules, '@vibase', 'cli'), version)
    const vibaseBin = join(modules, '.bin', 'vibase')
    const cliVersion = sh(vibaseBin, ['--version'], clientInstall).trim()
    if (cliVersion !== `vibase-cli/${version}`)
      throw new ReleaseRefusal(`the installed vibase prints ${cliVersion}, expected vibase-cli/${version}`)
    const redirect = spawnSync(vibaseBin, ['instance', 'status', '--env', 'check'], {
      cwd: clientInstall,
      env: cleanEnv(),
      encoding: 'utf8',
    })
    const expectedRedirect = `instance commands moved to the server package: in an empty folder run npx @vibase/server-d1@${version} init, then in that folder npx vibase-server <command> …\n`
    if (redirect.status !== 2 || redirect.stderr !== expectedRedirect || redirect.stdout !== '')
      throw new ReleaseRefusal(
        `the installed \`vibase instance status\` did not redirect (exit ${redirect.status}): ${redirect.stderr.trim()}`,
      )
    log(
      `client installed alone (node_modules: @vibase/cli only): ${cliVersion}; vibase instance status prints the redirect and exits 2`,
    )

    // 4. the server, installed alone into another empty directory.
    const install = empty(root, 'install-server')
    npmInstall(install, serverTarball, clientTarball)
    const installed = join(install, 'node_modules', '@vibase', 'server-d1')
    assertNoForbidden(installed, { databaseIds })
    assertServerLayout(installed, version, listSkillNames(join(REPO, 'skills')))
    const serverBin = join(install, 'node_modules', '.bin', 'vibase-server')
    const serverVersion = sh(serverBin, ['--version'], install).trim()
    if (serverVersion !== `vibase-server/${manifest.version} (${manifest.commit})`)
      throw new ReleaseRefusal(
        `the installed vibase-server prints ${serverVersion}, expected vibase-server/${manifest.version} (${manifest.commit})`,
      )
    const wranglerBin = join(install, 'node_modules', '.bin', 'wrangler')
    const wranglerVersion = sh(wranglerBin, ['--version'], install, wranglerEnv())
      .trim()
      .split('\n')
      .at(-1)!
      .replace(/^.*?(\d+\.\d+\.\d+).*$/, '$1')
    if (wranglerVersion !== manifest.wrangler)
      throw new ReleaseRefusal(`the installed wrangler is ${wranglerVersion}, release.json names ${manifest.wrangler}`)
    log(`${serverVersion}; wrangler ${wranglerVersion}`)

    // 4a. [[AGT1045]] D8: the installed server resolves the `vibase` of the installed `@vibase/cli`, as the deploy tooling does (its package.json's bin, never the PATH), and that program is this release's.
    const cliPackage = createRequire(join(installed, 'package.json')).resolve('@vibase/cli/package.json')
    const cliBin = (JSON.parse(readFileSync(cliPackage, 'utf8')) as { bin?: Record<string, string> }).bin?.vibase
    if (cliBin === undefined)
      throw new ReleaseRefusal('the @vibase/cli the installed server resolves has no vibase bin')
    const resolvedVersion = sh(process.execPath, [join(dirname(cliPackage), cliBin), '--version'], install).trim()
    if (resolvedVersion !== `vibase-cli/${version}`)
      throw new ReleaseRefusal(
        `the @vibase/cli the installed server resolves prints ${resolvedVersion}, expected vibase-cli/${version}`,
      )
    log(`the installed server resolves the installed @vibase/cli bin: ${resolvedVersion}`)

    // 4b. the installed `vibase-server` ([[OPS231]] D12, [[OPS240]] D21, [[DX956]] D1): `--help` lists the commands; `status` outside an instance folder proves the command runs and refuses at the missing `vibase.json`, before any network call.
    const help = sh(serverBin, ['--help'], install)
    if (!/vibase-server status \[--secrets-file/.test(help))
      throw new ReleaseRefusal('the installed `vibase-server --help` does not print the commands')
    const missing = serverHelpProblems(help)
    if (missing.length > 0)
      throw new ReleaseRefusal(`the installed \`vibase-server --help\` does not list: ${missing.join('; ')}`)
    const emptyConfig = join(root, 'empty-config')
    mkdirSync(emptyConfig)
    const noSettings = spawnSync(serverBin, ['status'], {
      cwd: install,
      env: { ...cleanEnv(), XDG_CONFIG_HOME: emptyConfig },
      encoding: 'utf8',
    })
    const expectedPath = 'no vibase.json in this folder or above'
    if (noSettings.status !== 2 || !noSettings.stderr.includes(expectedPath))
      throw new ReleaseRefusal(
        `the installed \`vibase-server status\` did not refuse at the missing vibase.json (exit ${noSettings.status}): ${noSettings.stderr.trim()}`,
      )
    log(`vibase-server: --help ok; status refuses outside an instance folder (exit 2)`)
    // [[OPS494]]: the installed `init` writes a secrets file (mode 600) into the empty config home, and a second run refuses to overwrite it.
    const initConfig = join(root, 'init-config')
    // [[DX956]] D7: init runs in an empty folder of its own.
    const initFolder = empty(root, 'init-folder')
    const initArgs = [
      'init',
      // [[DX961]]: init pins and installs the version that runs it; this build is not on the registry, so the folder installs the tarball under test.
      '--package',
      serverTarball,
      '--env',
      'check',
      '--api-host',
      'api.check.example.com',
      '--auth',
      'none',
      '--email',
      'none',
      '--yes',
    ]
    // [[AGT1045]] D8: the server depends on `@vibase/cli` at its own exact version, and this build is not on the registry. `init` installs with a bare `npm install`, so an `npm` first on its PATH adds the built cli tarball to that one command (as `beside` does above); everything else passes through to the real npm.
    const shimDir = empty(root, 'npm-shim')
    const realNpm = sh('which', ['npm'], root).trim()
    const shim = join(shimDir, 'npm')
    writeFileSync(
      shim,
      `#!/bin/sh\nif [ "$1" = install ] && [ $# -eq 1 ]; then exec '${realNpm}' install '${clientTarball}'; fi\nexec '${realNpm}' "$@"\n`,
    )
    chmodSync(shim, 0o755)
    const initRun = () =>
      spawnSync(serverBin, initArgs, {
        cwd: initFolder,
        env: { ...cleanEnv(), PATH: `${shimDir}:${cleanEnv().PATH ?? process.env.PATH}`, XDG_CONFIG_HOME: initConfig },
        encoding: 'utf8',
      })
    const secretsFile = join(initConfig, 'vibase', 'instances', 'check.env')
    const first = initRun()
    if (
      first.status !== 0 ||
      !existsSync(secretsFile) ||
      (statSync(secretsFile).mode & 0o777) !== 0o600 ||
      !existsSync(join(initFolder, 'package.json')) ||
      !existsSync(join(initFolder, 'node_modules', '@vibase', 'server-d1', 'release.json'))
    )
      throw new ReleaseRefusal(
        `the installed \`vibase-server init\` did not write ${secretsFile} at mode 600, the folder's package.json and its installed copy (exit ${first.status}): ${first.stderr.trim()}`,
      )
    // [[OPS501]], [[DX956]]: init also writes `vibase.json` into the folder, marked `stage: "init"`, which setup reads.
    const settingsFile = join(initFolder, 'vibase.json')
    let written: { stage?: unknown; api_host?: unknown } = {}
    try {
      written = JSON.parse(readFileSync(settingsFile, 'utf8'))
    } catch {}
    if (written.stage !== 'init' || written.api_host !== 'api.check.example.com')
      throw new ReleaseRefusal(
        `the installed \`vibase-server init\` did not write ${settingsFile} with stage "init" and the --api-host given`,
      )
    if (initRun().status !== 2)
      throw new ReleaseRefusal(
        'the installed `vibase-server init` overwrote or did not refuse a second run in the instance folder it made',
      )
    log(
      'vibase-server init: writes the secrets file (mode 600) and the settings file (stage init), and refuses to overwrite',
    )
    // [[OPS234]]: `upgrade` is in the installed bundle, refuses at the same missing settings file, and the installed wrangler accepts the exact deploy argument list
    // `upgrade` builds (plus `--dry-run`, which makes no network call) against a config generated from a sample settings file; the settings' vars must survive `--var`.
    // [[OPS487]]: `redeploy` is listed beside `upgrade` (no `--rollback`: `serverHelpProblems` above judged both lines), and refuses at the same missing settings file.
    if (
      !/vibase-server redeploy \[--dry-run\] \[--yes\] \[--schema <path>\]/.test(help) ||
      /upgrade \[--dry-run\] \[--rollback\]/.test(help)
    )
      throw new ReleaseRefusal(
        'the installed `vibase-server --help` does not list `redeploy [--dry-run] [--yes] [--schema <path>]` and `upgrade [--dry-run]` without `--rollback`',
      )
    const noSettingsRedeploy = spawnSync(serverBin, ['redeploy'], {
      cwd: install,
      env: { ...cleanEnv(), XDG_CONFIG_HOME: emptyConfig },
      encoding: 'utf8',
    })
    if (noSettingsRedeploy.status !== 2 || !noSettingsRedeploy.stderr.includes(expectedPath))
      throw new ReleaseRefusal(
        `the installed \`vibase-server redeploy\` did not refuse at the missing settings file (exit ${noSettingsRedeploy.status}): ${noSettingsRedeploy.stderr.trim()}`,
      )
    const noSettingsUpgrade = spawnSync(serverBin, ['upgrade'], {
      cwd: install,
      env: { ...cleanEnv(), XDG_CONFIG_HOME: emptyConfig },
      encoding: 'utf8',
    })
    if (noSettingsUpgrade.status !== 2 || !noSettingsUpgrade.stderr.includes(expectedPath))
      throw new ReleaseRefusal(
        `the installed \`vibase-server upgrade\` did not refuse at the missing settings file (exit ${noSettingsUpgrade.status}): ${noSettingsUpgrade.stderr.trim()}`,
      )
    const sample = {
      env: 'check',
      worker: 'vb-check',
      api_host: 'api.check.invalid',
      d1: { name: 'vb-check', id: '0f5a1c2e-3b4d-4e6f-8a9b-1c2d3e4f5a6b' },
      r2_bucket: 'vb-check-bodies',
      workflow: { name: 'vb-check-gmail-sync' },
      // [[CORE931]] P2: the record as this release writes it; the deploy config must carry the JOBS Workflow under it (asserted below).
      jobs_workflow: { name: 'vb-check-jobs' },
      vars: { AUTH_PROVIDER: '', SAMPLE_SETTING: 'kept-by-var' },
    }
    const dryRun = withGeneratedConfig({ packageDir: installed, settings: sample, tmpRoot: root }, (configPath) =>
      sh(wranglerBin, [...deployArgs(manifest.version, manifest.commit, configPath), '--dry-run'], root, wranglerEnv()),
    )
    // [[CHN1068]] D6: the composed deploys. The installed package's core is composed, by the generator the deploy runs, with the folder's connectors: first none, then the released sandbox with the kit installed from their tarballs (CHN1071 D6).
    // The installed wrangler accepts each bundle's upload (`--dry-run`), and step 8 runs the one with the connector in workerd.
    const composeDeps = {
      packageDir: installed,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      runWrangler: (args: string[], o: { cwd: string; env: Record<string, string>; input?: string }) => {
        const r = spawnSync(wranglerBin, args, { cwd: o.cwd, env: o.env, encoding: 'utf8', input: o.input })
        return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
      },
    } as unknown as InstanceDeps
    const composedFolder = (name: string, connector: boolean): string => {
      const dir = empty(root, name)
      writeFileSync(join(dir, 'package.json'), '{"name":"composed","private":true,"type":"module"}\n')
      if (connector) {
        npmInstall(dir, connectorTarball, sandboxTarball)
        mkdirSync(join(dir, 'connectors'), { recursive: true })
        writeFileSync(join(dir, 'connectors', 'sandbox.ts'), SANDBOX_CONNECTOR)
      }
      return dir
    }
    const composed: Record<'none' | 'sandbox', PreparedWorker> = { none: null as never, sandbox: null as never }
    for (const [label, connector] of [
      ['none', false],
      ['sandbox', true],
    ] as const) {
      const w = prepareWorker(composeDeps, composedFolder(`composed-${label}`, connector))
      composed[label] = w
      const out = withGeneratedConfig(
        { packageDir: installed, settings: sample, tmpRoot: root, workerBundle: w.bundle },
        (configPath) =>
          sh(
            wranglerBin,
            [...deployArgs(manifest.version, manifest.commit, configPath, w.digest), '--dry-run'],
            root,
            wranglerEnv(),
          ),
      )
      for (const needle of ['VERSION', 'COMMIT', 'BUNDLE', 'Total Upload'])
        if (!out.includes(needle))
          throw new ReleaseRefusal(
            `the installed wrangler's deploy --dry-run of the composed Worker (${label}) did not report ${needle}: ${out.trim()}`,
          )
      if (w.connectors.join() !== (connector ? 'sandbox' : ''))
        throw new ReleaseRefusal(`the composed Worker (${label}) holds connectors [${w.connectors.join(', ')}]`)
      log(`composed deploy (${label}): ${workerLine(w, null)}; the installed wrangler's --dry-run accepts it`)
    }
    const sampleWorkflows = withGeneratedConfig(
      { packageDir: installed, settings: sample, tmpRoot: root },
      (configPath) =>
        (
          JSON.parse(readFileSync(configPath, 'utf8')) as {
            workflows?: Array<{ binding: string; name: string; class_name: string }>
          }
        ).workflows ?? [],
    )
    const jobsEntry = sampleWorkflows.find((w) => w.binding === 'JOBS')
    if (jobsEntry?.name !== 'vb-check-jobs' || jobsEntry.class_name !== 'JobWorkflow')
      throw new ReleaseRefusal(
        `the installed deploy config does not bind JOBS to JobWorkflow under the record's jobs_workflow (got ${JSON.stringify(sampleWorkflows)})`,
      )
    for (const needle of [`VERSION`, `COMMIT`, `SAMPLE_SETTING`, `Total Upload`])
      if (!dryRun.includes(needle))
        throw new ReleaseRefusal(
          `the installed wrangler's deploy --dry-run of the upgrade argument list did not report ${needle}: ${dryRun.trim()}`,
        )
    // [[OPS307]]: `owner-reset` is in the installed bundle and refuses at the same missing settings file (exit 2) before any network call.
    const noSettingsReset = spawnSync(serverBin, ['owner-reset'], {
      cwd: install,
      env: { ...cleanEnv(), XDG_CONFIG_HOME: emptyConfig },
      encoding: 'utf8',
    })
    if (noSettingsReset.status !== 2 || !noSettingsReset.stderr.includes(expectedPath))
      throw new ReleaseRefusal(
        `the installed \`vibase-server owner-reset\` did not refuse at the missing settings file (exit ${noSettingsReset.status}): ${noSettingsReset.stderr.trim()}`,
      )
    log(
      'vibase-server upgrade and redeploy: help lists them; refuses at the missing settings file (exit 2); the installed wrangler accepts the deploy argument list (--dry-run) with the settings vars and the VERSION and COMMIT vars',
    )

    // [[OPS232]]: `setup` is in the installed bundle, refuses at the missing secrets file (an empty config home, no Cloudflare values), and the bundle carries the bootstrap
    // program in the one file: no lazy chunk, no root `.env` loader. cli/ holds server.js alone: the client is another package.
    if (!/vibase-server setup \[--api-host <host> \| --workers-dev\]/.test(help))
      throw new ReleaseRefusal(
        'the installed `vibase-server --help` does not list `setup [--api-host <host> | --workers-dev]`',
      )
    // [[DX956]]: `setup` reads its env from the folder's `vibase.json`; the init folder above holds one, so the refusal is the missing secrets file's. [[DX961]] D6: it runs from the folder's own installed copy (the bin init installed), the only copy `setup` accepts there.
    const noSecretsSetup = spawnSync(
      join(initFolder, 'node_modules', '.bin', 'vibase-server'),
      ['setup', '--auth', 'none'],
      {
        cwd: initFolder,
        env: { ...cleanEnv(), XDG_CONFIG_HOME: emptyConfig },
        encoding: 'utf8',
      },
    )
    const expectedSecrets = join(emptyConfig, 'vibase', 'instances', 'check.env')
    if (noSecretsSetup.status !== 2 || !noSecretsSetup.stderr.includes(expectedSecrets))
      throw new ReleaseRefusal(
        `the installed \`vibase-server setup\` did not refuse at the missing secrets file (exit ${noSecretsSetup.status}): ${noSecretsSetup.stderr.trim()}`,
      )
    const cliDir = join(installed, 'cli')
    const cliFiles = readdirSync(cliDir).sort()
    if (cliFiles.join() !== 'server.js')
      throw new ReleaseRefusal(
        `the installed cli/ holds ${cliFiles.join(', ')}, expected only server.js (a lazy chunk, or the client?)`,
      )
    const serverText = readFileSync(join(cliDir, 'server.js'), 'utf8')
    if (!serverText.includes('ops.init_deployment'))
      throw new ReleaseRefusal('the installed cli/server.js does not carry the bootstrap program')
    if (/\bfrom\s*["']\.{1,2}\//.test(serverText) || /\bimport\(\s*["']\.{1,2}\//.test(serverText))
      throw new ReleaseRefusal('the installed cli/server.js imports a file beside it (a lazy chunk)')
    if (/loadEnvFile/.test(serverText))
      throw new ReleaseRefusal('the installed cli/server.js carries the root .env loader')
    const clientText = readFileSync(join(modules, '@vibase', 'cli', 'cli', 'vibase.js'), 'utf8')
    log(
      `vibase-server setup: help lists it; refuses at ${expectedSecrets} (exit 2); cli/ is server.js (${serverText.length} bytes, bootstrap bundled, no chunk, no .env loader); the client's vibase.js (${clientText.length} bytes) carries none of ${CLIENT_MARKERS.join(', ')}`,
    )

    // 5. the npx path of D2: npm's own resolution of the single bin, from an empty directory, with a private npm cache so nothing is left behind and no stale copy is found.
    const execDir = empty(root, 'exec')
    const cache = empty(root, 'npm-cache')
    const exec = sh(
      'npm',
      [
        'exec',
        '--yes',
        '--prefer-offline',
        '--no-audit',
        '--no-fund',
        '--package',
        serverTarball,
        // [[AGT1045]] D8: beside the server, as in the installs above; this build's @vibase/cli is not on the registry.
        '--package',
        clientTarball,
        '--',
        'vibase-server',
        '--version',
      ],
      execDir,
      { ...cleanEnv(), npm_config_cache: cache },
    )
    if (exec.trim().split('\n').at(-1) !== serverVersion)
      throw new ReleaseRefusal(
        `npm exec --package <server tarball> -- vibase-server --version printed ${JSON.stringify(exec.trim())}, expected ${serverVersion}`,
      )
    log(`npm exec --package <server tarball> -- vibase-server --version: ${exec.trim()}`)

    // 5b. [[OPS784]] P3: the staged template installs outside the repo and its `deploy` script runs the installed `vibase-server deploy` (D1's premise: a package script runs a dependency's bin).
    // npm rewrites the pin to the tarball. [[OPS1044]] 1044.29: it runs as a production-branch build (`WORKERS_CI` and the branch variables set, no Cloudflare variable), so `deploy` reads no machine secrets file and no git remote,
    // and refuses at its first credential check: exit 2.
    const templateInstall = empty(root, 'install-template')
    cpSync(templateDir, templateInstall, { recursive: true })
    sh(
      'npm',
      ['install', '--prefer-offline', '--no-audit', '--no-fund', '--no-progress', serverTarball, clientTarball],
      templateInstall,
    )
    const templateMain = join(templateInstall, 'node_modules', '@vibase', 'server-d1', 'worker', 'core.js')
    if (!existsSync(templateMain))
      throw new ReleaseRefusal(
        `the template's main (node_modules/@vibase/server-d1/worker/core.js) does not resolve after the install`,
      )
    const installedBase = readFileSync(
      join(templateInstall, 'node_modules', '@vibase', 'server-d1', 'wrangler.base.jsonc'),
      'utf8',
    )
    const bindingProblems = templateProblems(templateDir, {
      pin: version,
      baseConfigText: installedBase,
      emptySchemaFile: EMPTY_SCHEMA_FILE,
      overridableKeys: OVERRIDABLE_KEYS,
    })
    if (bindingProblems.length > 0)
      throw new ReleaseRefusal(`the template does not match the installed base config: ${bindingProblems.join('; ')}`)
    const deploy = spawnSync('npm', ['run', 'deploy'], {
      cwd: templateInstall,
      env: { ...cleanEnv(), WORKERS_CI: '1', WORKERS_CI_BRANCH: 'main', VIBASE_PRODUCTION_BRANCH: 'main' },
      encoding: 'utf8',
    })
    const expectedDeploy = 'set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the environment'
    if (deploy.status !== 2 || !deploy.stderr.includes(expectedDeploy))
      throw new ReleaseRefusal(
        `\`npm run deploy\` in the installed template did not refuse at the missing Cloudflare variables (exit ${deploy.status}): ${deploy.stderr.trim()}`,
      )
    log(
      `template install: main resolves, binding names equal the installed base config; \`npm run deploy\` as a production-branch build without the Cloudflare variables exits 2 with "${expectedDeploy}"`,
    )

    // 6. every D23 (a) `exports` entry, resolved by Node from the consumer directory the server was installed into.
    const resolved = assertExportsResolve(install)
    log(`exports resolve from a consumer: ${resolved.map((r) => r.entry).join(', ')}`)

    // 7. the installed migrations on a fresh local D1, applied by the installed wrangler.
    const base = parse(readFileSync(join(installed, 'wrangler.base.jsonc'), 'utf8')) as Record<string, any>
    const d1Entries = base.d1_databases as Array<{ binding: string; database_id: string }>
    const dbId = d1Entries.find((d) => d.binding === 'DB')!.database_id
    const controlId = d1Entries.find((d) => d.binding === 'CONTROL_DB')?.database_id as string
    const config = join(root, 'check.wrangler.jsonc')
    writeFileSync(config, JSON.stringify(checkConfig(base, installed)))
    const persist = join(root, 'state')
    // The control database first, as `db:migrate:remote` does ([[OPS260]] D14), each from its own directory by binding.
    sh(
      wranglerBin,
      ['d1', 'migrations', 'apply', 'CONTROL_DB', '--local', '--persist-to', persist, '-c', config],
      root,
      wranglerEnv(),
    )
    sh(
      wranglerBin,
      ['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', persist, '-c', config],
      root,
      wranglerEnv(),
    )
    log(
      `applied ${manifest.control_migrations.length} control migrations to CONTROL_DB (vb-control) and ${manifest.migrations.length} migrations to DB (vb-crm) from the installed package, each from its own directory, to two fresh local D1s`,
    )

    // 8. the installed Worker and assets in workerd (the repo's Miniflare 4, as smoke:worker uses: wrangler 4.149.0's own Miniflare is a 5.x alpha with another API), VERSION and COMMIT from release.json.
    const workerDir = join(installed, 'worker')
    const mf = new Miniflare({
      port: 0,
      // Explicit module list: Better Auth's `import(variable)` defeats Miniflare's own module scan (workerd and wrangler accept it).
      modules: [
        // [[CHN1068]] D6: the composed bundle (the core and the sandbox), as a deploy uploads it, not the core alone.
        {
          type: 'ESModule',
          path: join(workerDir, 'worker.js'),
          contents: readFileSync(composed.sandbox.bundle, 'utf8'),
        },
        // [[CORE543]] P7: the schema module a deploy stages beside the Worker, as a Text module under the exact name the built Worker imports (the empty declaration `redeploy` attaches with no file).
        { type: 'Text', path: join(workerDir, 'vibase.schema.json'), contents: EMPTY_SCHEMA_FILE },
      ],
      modulesRoot: workerDir,
      compatibilityDate: manifest.compatibility_date,
      // The flags the installed base config carries, as a deploy would apply them ([[CORE243]] D2): a base config without nodejs_compat fails here, as it would remotely.
      compatibilityFlags: (base.compatibility_flags as string[] | undefined) ?? [],
      d1Databases: { DB: dbId, CONTROL_DB: controlId },
      d1Persist: join(persist, 'v3', 'd1'),
      r2Persist: false,
      r2Buckets: ['BODIES'],
      workflows: {
        GMAIL_SYNC: { name: 'vibase-check-gmail-sync', className: 'GmailSyncWorkflow' },
        // [[CORE931]] D16: the packed bundle's `JobWorkflow`, bound as the deploy binds it (Miniflare refuses to start if the bundle does not export the class).
        JOBS: { name: 'vibase-check-jobs', className: 'JobWorkflow' },
      },
      workflowsPersist: false,
      assets: {
        directory: join(installed, 'assets'),
        binding: 'ASSETS',
        routerConfig: {
          has_user_worker: true,
          static_routing: { user_worker: [...APP_RUN_WORKER_FIRST] },
        },
      },
      bindings: { AUTH_PROVIDER: '', CORS_ALLOWED_ORIGINS: '', VERSION: manifest.version, COMMIT: manifest.commit },
      outboundService: () => new Response('no network in the release check', { status: 502 }),
    })
    try {
      const url = await mf.ready
      const res = await fetch(new URL('/health', url))
      const health = (await res.json()) as Record<string, any>
      const ok =
        res.status === 200 &&
        health.status === 'ok' &&
        health.version === manifest.version &&
        health.commit === manifest.commit &&
        health.migrations?.status === 'current' &&
        health.schema === null
      if (!ok)
        throw new ReleaseRefusal(
          `/health from the installed Worker is wrong (${res.status}): ${JSON.stringify(health)}`,
        )
      log(`/health ${JSON.stringify(health)}`)
      // Both databases, read through the workerd bindings the Worker gets, each against its own list in release.json: applied equals shipped, exactly.
      for (const [binding, shipped] of [
        ['DB', manifest.migrations],
        ['CONTROL_DB', manifest.control_migrations],
      ] as const) {
        const state = await readMigrationState(
          (await mf.getD1Database(binding)) as unknown as D1Like,
          shipped.map((m) => m.name),
        )
        if (state.status !== 'current')
          throw new ReleaseRefusal(
            `the ${binding} tracker the installed Worker sees is ${state.status}, expected current (${shipped.length} migrations)`,
          )
        log(`${binding} tracker: current (${state.applied.length} applied = ${shipped.length} shipped)`)
      }
      // [[UI507]] D6, P5, [[UI510]] P4: the old app paths, the old auth paths and `/connect` are ordinary unknown paths: never a page or a redirect. This instance is uninitialised, so the router's gate answers 503 before its 404; the Worker suites pin the 404 on a ready one.
      const old = await Promise.all(
        [
          '/connect?x=1',
          '/connect/connect.js',
          '/home',
          '/accounts',
          '/agents',
          '/sign-in',
          '/invite',
          '/reset-password',
          '/consent',
          '/device',
        ].map(async (p) => {
          const r = await fetch(new URL(p, url), { redirect: 'manual' })
          return { p, status: r.status, location: r.headers.get('location') }
        }),
      )
      const oldLine = old.map((o) => `${o.p} ${o.status}${o.location ? ` -> ${o.location}` : ''}`).join(', ')
      if (old.some((o) => (o.status !== 404 && o.status !== 503) || o.location !== null))
        throw new ReleaseRefusal(
          `an old page path is still served (expected 404, or 503 before initialisation, for each): ${oldLine}`,
        )
      log(oldLine)
      // [[UI507]] D1, D2: the workspace app's pages are at /app/<page>; `/` and `/app` redirect to Home. [[UI504]] D3: its bundle is at /assets/app/ and nowhere else.
      const home = await fetch(new URL('/app/home', url), { redirect: 'manual' })
      const appJs = await fetch(new URL('/assets/app/app.js', url))
      const oldAppJs = await fetch(new URL('/app/app.js', url))
      const root = await fetch(new URL('/', url), { redirect: 'manual' })
      const appRoot = await fetch(new URL('/app', url), { redirect: 'manual' })
      if (
        home.status !== 200 ||
        appJs.status !== 200 ||
        oldAppJs.status !== 404 ||
        root.status !== 302 ||
        root.headers.get('location') !== '/app/home' ||
        appRoot.status !== 302 ||
        appRoot.headers.get('location') !== '/app/home'
      )
        throw new ReleaseRefusal(
          `the workspace app is not served: /app/home ${home.status}, /assets/app/app.js ${appJs.status}, /app/app.js ${oldAppJs.status}, / ${root.status} -> ${root.headers.get('location')}, /app ${appRoot.status} -> ${appRoot.headers.get('location')}`,
        )
      log(
        `/app/home ${home.status}, /assets/app/app.js ${appJs.status}, /app/app.js ${oldAppJs.status}, / ${root.status} -> ${root.headers.get('location')}, /app ${appRoot.status} -> ${appRoot.headers.get('location')}`,
      )
      // [[UI467]] D1, D14: the Connected accounts page is served beside Home, and nothing below it.
      const accounts = await fetch(new URL('/app/accounts', url), { redirect: 'manual' })
      const accountsBelow = await fetch(new URL('/app/accounts/x', url), { redirect: 'manual' })
      if (accounts.status !== 200 || accountsBelow.status !== 404)
        throw new ReleaseRefusal(
          `the Connected accounts page is not served: /app/accounts ${accounts.status}, /app/accounts/x ${accountsBelow.status}`,
        )
      log(`/app/accounts ${accounts.status}, /app/accounts/x ${accountsBelow.status}`)
      // [[UI459]] D1: the Agents page, likewise.
      const agentsPage = await fetch(new URL('/app/agents', url), { redirect: 'manual' })
      const agentsBelow = await fetch(new URL('/app/agents/x', url), { redirect: 'manual' })
      if (agentsPage.status !== 200 || agentsBelow.status !== 404)
        throw new ReleaseRefusal(
          `the Agents page is not served: /app/agents ${agentsPage.status}, /app/agents/x ${agentsBelow.status}`,
        )
      log(`/app/agents ${agentsPage.status}, /app/agents/x ${agentsBelow.status}`)
      return {
        clientInstallPath: clientInstall,
        serverInstallPath: install,
        cliVersion,
        serverVersion,
        wranglerVersion,
        health,
      }
    } finally {
      await mf.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const version = readReleaseVersion(REPO)
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  let tarballs
  try {
    tarballs = resolveCheckArgs(args, join(PKG, 'dist'), version)
  } catch (e) {
    if (!(e instanceof CheckUsageError)) throw e
    console.error(CHECK_USAGE)
    process.exit(2)
  }
  try {
    await checkRelease(tarballs)
    console.log('release check passed')
  } catch (e) {
    console.error(`release check FAILED: ${e instanceof Error ? e.message : String(e)}`)
    process.exitCode = 1
  }
}
