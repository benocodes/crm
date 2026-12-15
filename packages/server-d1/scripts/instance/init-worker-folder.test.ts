// [[DX944]] groups 1, 2 and 4: `init --worker` writes a complete instance folder through the one folder writer, refuses in a wrong folder or with wrong flags before any write, and leaves no half-written state.
// The Cloudflare world, `/health` and wrangler are the fakes of `init-worker.test.ts` (the moved [[OPS732]] suite, group 3); the spawner is a fake, so the install is a recorded call.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { isVibaseFolder, releaseVersion } from './folder-package.js'
import { runInit } from './init.js'
import { EMPTY_SCHEMA_FILE } from './schema-file.js'
import { ACCOUNT, cleanup, mkTmp, TOKEN } from './test-kit.js'
import { loadHealth, world, type LinkWorld } from './link-kit.js'

afterEach(cleanup)
beforeAll(loadHealth, 60_000)

const attach = (w: LinkWorld, extra: string[] = []) => runInit(['--worker', 'vb-demo', '--yes', ...extra], w.deps)
const listing = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort() : []
const schemaFile = (text: string): string => {
  const p = join(mkTmp('dx944-schema-'), 'schema.json')
  writeFileSync(p, text)
  return p
}

describe('1. init --worker writes a complete folder', () => {
  it('vibase.json (the full record), the --schema bytes, .gitignore, the exact pin, AGENTS.md and CLAUDE.md, and one install', async () => {
    const w = world()
    // Empty, but not the bytes the writer would make: proves the file is copied, not regenerated.
    const bytes = '{ "version": 1,   "define": {} }\n'
    expect(await attach(w, ['--schema', schemaFile(bytes)]), w.all()).toBe(0)
    const record = JSON.parse(readFileSync(join(w.folder, 'vibase.json'), 'utf8')) as Record<string, unknown>
    expect(record).toMatchObject({
      env: 'demo',
      worker: 'vb-demo',
      api_host: 'api.demo.invalid',
      d1: { name: 'recorded-crm' },
      control_d1: { name: 'recorded-control' },
      r2_bucket: 'recorded-bodies',
      workflow: { name: 'recorded-sync' },
      jobs_workflow: { name: 'vb-jobs-demo' },
      repo_notice: true,
    })
    expect(record).not.toHaveProperty('version')
    expect(record).not.toHaveProperty('schema')
    expect(readFileSync(join(w.folder, 'vibase.schema.json'), 'utf8')).toBe(bytes)
    expect(readFileSync(join(w.folder, '.gitignore'), 'utf8')).toBe('.env\nnode_modules/\n.wrangler/\n')
    const pkg = JSON.parse(readFileSync(join(w.folder, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(pkg.dependencies['@vibase/server-d1']).toBe(releaseVersion(w.deps.packageDir))
    expect(readFileSync(join(w.folder, 'AGENTS.md'), 'utf8')).toContain('Working in this folder')
    expect(readFileSync(join(w.folder, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n')
    expect(w.spawned).toHaveLength(1)
    expect(w.spawned[0]).toMatchObject({ command: 'npm', args: ['install'], cwd: w.folder })
    expect(isVibaseFolder(w.folder)).toBe(true)
    expect(w.out.join('\n')).toMatch(
      /next:\n( {2}git init[^\n]*\n)? {2}git add -A && git commit [^\n]*\n {2}npx vibase-server status\n {2}npx vibase-server upgrade/,
    )
  })

  it('with no --schema the folder holds the empty declaration; --package is the pin as given', async () => {
    const w = world()
    expect(await attach(w, ['--package', './vibase-server-d1-9.9.9.tgz']), w.all()).toBe(0)
    expect(readFileSync(join(w.folder, 'vibase.schema.json'), 'utf8')).toBe(EMPTY_SCHEMA_FILE)
    const pkg = JSON.parse(readFileSync(join(w.folder, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(pkg.dependencies['@vibase/server-d1']).toBe('./vibase-server-d1-9.9.9.tgz')
  })
})

describe('2. modes and folders refuse before any write', () => {
  interface Case {
    name: string
    arrange?: (w: LinkWorld) => void
    argv: string[]
    err: RegExp
  }
  const CASES: Case[] = [
    {
      name: 'a non-empty folder',
      arrange: (w) => writeFileSync(join(w.folder, 'notes.txt'), 'x'),
      argv: ['--worker', 'vb-demo'],
      err: /is not empty \(notes\.txt\)/,
    },
    {
      name: 'a folder holding only a vibase.json',
      arrange: (w) => writeFileSync(join(w.folder, 'vibase.json'), '{}'),
      argv: ['--worker', 'vb-demo'],
      err: /is not empty \(vibase\.json\)/,
    },
    {
      name: 'a folder holding only a vibase.schema.json',
      arrange: (w) => writeFileSync(join(w.folder, 'vibase.schema.json'), '{"version":1,"define":{}}\n'),
      argv: ['--worker', 'vb-demo'],
      err: /is not empty \(vibase\.schema\.json\)/,
    },
    {
      name: 'a Vibase folder (961.12)',
      arrange: (w) => {
        writeFileSync(join(w.folder, 'vibase.json'), '{}')
        writeFileSync(
          join(w.folder, 'package.json'),
          JSON.stringify({ dependencies: { '@vibase/server-d1': '0.5.0' } }),
        )
      },
      argv: ['--worker', 'vb-demo'],
      err: /already an instance folder[^\n]*not --worker/,
    },
    {
      name: '--worker with --from',
      argv: ['--worker', 'vb-demo', '--from', 'demo'],
      err: /--from moves[^\n]*--worker/,
    },
    {
      name: '--worker with --api-host',
      argv: ['--worker', 'vb-demo', '--api-host', 'api.demo.invalid'],
      err: /--worker attaches[^\n]*--api-host/,
    },
    {
      name: '--worker with --owner-email',
      argv: ['--worker', 'vb-demo', '--owner-email', 'o@x.com'],
      err: /--worker attaches[^\n]*--owner-email/,
    },
    {
      name: '--worker with a flag the mode does not take (--gcp-project)',
      argv: ['--worker', 'vb-demo', '--gcp-project', 'p'],
      err: /--worker attaches[^\n]*--gcp-project/,
    },
    { name: '--worker with an unknown flag', argv: ['--worker', 'vb-demo', '--token', 'x'], err: /--token/ },
    {
      name: '--schema without --worker',
      argv: ['--env', 'demo', '--api-host', 'api.demo.invalid', '--owner-email', 'o@x.com', '--schema', 'x.json'],
      err: /--schema only apply with --worker/,
    },
  ]
  it.each(CASES)(
    '$name: exit 2, names the problem, and the folder and the config directory are as they were',
    async (c) => {
      const w = world()
      c.arrange?.(w)
      const folder = listing(w.folder)
      const config = listing(w.config)
      expect(await runInit([...c.argv, '--yes'], w.deps), w.all()).toBe(2)
      expect(w.err.join('\n')).toMatch(c.err)
      expect(w.err.join('\n')).toMatch(/^vibase-server init: /)
      expect(listing(w.folder)).toEqual(folder)
      expect(listing(w.config)).toEqual(config)
      expect(w.spawned).toEqual([])
      expect(w.fetchUrls).toEqual([])
    },
  )
})

describe('4. no half-written state', () => {
  it('--dry-run and a declined prompt write nothing in the folder or the config directory', async () => {
    for (const [extra, terminal, answers] of [
      [['--dry-run'], false, []],
      [[], true, ['n']],
    ] as const) {
      const w = world({}, { terminal, answers: [...answers] })
      const config = listing(w.config)
      expect(await runInit(['--worker', 'vb-demo', ...extra], w.deps), w.all()).toBe(0)
      expect(listing(w.folder), extra.join()).toEqual([])
      expect(listing(w.config), extra.join()).toEqual(config)
      expect(w.spawned).toEqual([])
    }
  })

  it('a write that fails part way undoes what this run made and exits 3', async () => {
    const w = world({}, { terminal: true, answers: ['y'] })
    const ask = w.deps.question.ask.bind(w.deps.question)
    // After the question: a directory where package.json goes, so the folder writer fails after the other files are made.
    w.deps.question.ask = (prompt) => {
      mkdirSync(join(w.folder, 'package.json'))
      return ask(prompt)
    }
    const config = listing(w.config)
    expect(await runInit(['--worker', 'vb-demo'], w.deps), w.all()).toBe(3)
    expect(w.err.join('\n')).toMatch(/could not write/)
    // Only what was put there before the write is left: nothing of this run's.
    expect(listing(w.folder)).toEqual(['package.json'])
    expect(listing(w.config)).toEqual(config)
    expect(w.spawned).toEqual([])
  })

  it('an install failure leaves a Vibase folder, and a second init finishes it', async () => {
    let installs = 0
    // The folder's copy is "installed" once the second install ran.
    const w: LinkWorld = world(
      {},
      {
        spawn: () => ({ status: ++installs === 1 ? 1 : 0 }),
        folderPackage: () => (installs >= 2 ? w.pkg.dir : null),
      },
    )
    expect(await attach(w), w.all()).toBe(3)
    expect(w.err.join('\n')).toMatch(/install failed[^\n]*run init again/)
    expect(isVibaseFolder(w.folder)).toBe(true)
    expect(existsSync(join(w.folder, 'AGENTS.md'))).toBe(true)
    const files = listing(w.folder)
    await runInit([], w.deps)
    expect(w.err.join('\n')).not.toMatch(/is not empty/)
    expect(w.spawned.map((s) => [s.command, s.args[0]])).toEqual([
      ['npm', 'install'],
      ['npm', 'install'],
    ])
    expect(listing(w.folder)).toEqual(files)
  })

  it('the machine secrets file is created from the environment only when missing, and never overwritten', async () => {
    const first = world()
    expect(await attach(first), first.all()).toBe(0)
    expect(statSync(first.defaultSecrets).mode & 0o777).toBe(0o600)
    expect(readFileSync(first.defaultSecrets, 'utf8')).toContain(`CLOUDFLARE_API_TOKEN=${TOKEN}`)

    const second = world()
    const mine = `CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\nCLOUDFLARE_API_TOKEN=${TOKEN}\n# mine\nEXTRA=1\n`
    mkdirSync(second.instances, { recursive: true })
    writeFileSync(second.defaultSecrets, mine, { mode: 0o600 })
    expect(await attach(second), second.all()).toBe(0)
    expect(readFileSync(second.defaultSecrets, 'utf8')).toBe(mine)
    expect(second.out.join('\n')).toContain('exists and is left as it is')
  })

  it('nothing secret lands in the folder', async () => {
    const w = world()
    expect(await attach(w), w.all()).toBe(0)
    for (const f of listing(w.folder)) {
      const p = join(w.folder, f)
      if (!statSync(p).isFile()) continue
      const text = readFileSync(p, 'utf8')
      expect(text, f).not.toContain(TOKEN)
      expect(text, f).not.toContain(ACCOUNT)
    }
  })
})
