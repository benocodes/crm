// `vibase-server status` ([[OPS210]] D15, [[OPS231]]): the gate's reads and the upgrade plan. Read-only: it writes nothing remote,
// asks nothing and never runs a write command.
import { parseArgs } from 'node:util'
import { statusOf } from '../remote.js'
import {
  databasesCurrent,
  differentBuildLines,
  diffLines,
  pendingLines,
  runGate,
  sameVersionDifferentBuild,
} from './gate.js'
import { committedStateLine } from './committed-config.js'
import { folderSchemaRun } from './folder.js'
import { readFolderPin, SERVER_PACKAGE } from './folder-package.js'
import { folderSchemaFileLine, liveSchemaFileLine } from './schema-file.js'
import { InstanceRefusal, isRefusal, type InstanceDeps } from './types.js'
import { driftStatusLines, readLive } from './worker-drift.js'

/** Exit codes: 0 the instance is at this release and `current`; 1 it is not (a plan or a note was printed); 2 refused. */
export const EXIT_CURRENT = 0
export const EXIT_BEHIND = 1
export const EXIT_REFUSED = 2

export async function runStatus(argv: string[], deps: InstanceDeps): Promise<number> {
  try {
    let values: { 'secrets-file'?: string }
    try {
      values = parseArgs({
        args: argv,
        strict: true,
        allowPositionals: false,
        options: { 'secrets-file': { type: 'string' } },
      }).values
    } catch (e) {
      const rollback = argv.includes('--rollback')
      throw new InstanceRefusal(
        rollback
          ? '--rollback was replaced by vibase-server redeploy; status does not accept it'
          : `${e instanceof Error ? e.message : 'bad arguments'}; usage: vibase-server status [--secrets-file <path>]`,
      )
    }
    const g = await runGate({ secretsPath: values['secrets-file'], sweepCounts: true, committed: 'report' }, deps)
    const expected = g.manifest.migrations.map((m) => m.name)
    const migrations = statusOf(g.applied, expected)
    deps.out(`package: vibase-server/${g.manifest.version} (${g.manifest.commit})`)
    deps.out(
      `instance: ${g.settings.env} at https://${g.settings.api_host} (worker ${g.settings.worker}, settings ${g.settingsPath})`,
    )
    deps.out(`live: version ${g.live.version}${g.live.commit ? `, commit ${g.live.commit}` : ''}`)
    // [[DX961]]: the folder's pin beside the live version, so an out-of-date pin shows before an upgrade is asked for.
    const pin = readFolderPin(g.folder.dir)
    deps.out(
      pin === null
        ? `pinned: none (${g.folder.dir}/package.json has no ${SERVER_PACKAGE} dependency)`
        : `pinned: ${SERVER_PACKAGE} ${pin} in ${g.folder.dir}/package.json`,
    )
    deps.out(liveSchemaFileLine(g.live.schemaFile))
    deps.out(folderSchemaFileLine(folderSchemaRun(g.folder)))
    deps.out(committedStateLine(g.folderConfig.state))
    // [[OPS960]] D8: the live Worker's settings against the last deploy, read-only; an unreadable answer is said, never a refusal.
    try {
      const live = await readLive(
        { accountId: g.secrets.CLOUDFLARE_ACCOUNT_ID, apiToken: g.secrets.CLOUDFLARE_API_TOKEN },
        g.settings.worker,
        deps.fetch,
      )
      for (const l of driftStatusLines(
        {
          folderDir: g.folder.dir,
          packageDir: deps.packageDir,
          settings: g.settings,
          overrides: g.folderConfig.overrides,
        },
        live,
      ))
        deps.out(l)
    } catch (e) {
      if (!isRefusal(e)) throw e
      deps.out(`worker settings: not compared (${e.message.split(':')[0]})`)
    }
    for (const n of g.notes) deps.out(`note: ${n}`)
    for (const l of diffLines(g)) deps.out(l)
    const sameVersion = g.live.version === g.manifest.version
    // [[OPS487]] D7: the same comparison `upgrade` stops on, so the two cannot disagree.
    if (sameVersionDifferentBuild(g)) {
      for (const l of differentBuildLines(g)) deps.out(l)
      return EXIT_BEHIND
    }
    if (sameVersion && databasesCurrent(g, migrations)) {
      deps.out(`plan: nothing to do, the instance is at ${g.manifest.version}`)
      return EXIT_CURRENT
    }
    deps.out(`plan: live ${g.live.version} -> package ${g.manifest.version}`)
    for (const l of pendingLines(g)) deps.out(l)
    return EXIT_BEHIND
  } catch (e) {
    if (!isRefusal(e)) throw e
    deps.err(`vibase-server status: ${e.message}`)
    return EXIT_REFUSED
  }
}
