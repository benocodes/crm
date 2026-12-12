// [[OPS237]] D20, P4: the two pages of the docs site tell the truth about the programs. Every `vibase-server` line names a subcommand and only flags the shipped
// parsers accept (asked of the parsers themselves, one flag at a time, not a hand list); every `vibase` line names a real client command (the commands derived
// from the API's own OpenAPI documents, plus the hand commands of the client's help); the tarball names are D2's; the repo-script path is under "From source".
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { createApp, openApiPath, SURFACES } from '@vibase/api'
import { deriveCommands, RESERVED_FLAGS, mergeDocuments } from '../../../cli/src/derive.js'
import { GLOBAL_FLAGS, HAND_COMMANDS } from '../../../cli/src/help.js'
import { runInstance } from './main.js'
import { NO_EMAIL_STATEMENT } from '../setup/verify-better-auth.js'
import { INSTANCE_HELP } from './main.js'
import { serverHelpProblems } from '../../../release/src/help-assertions.js'
import { checkSetupFlags } from './setup-args.js'
import { parseSchemaFile } from '../../../api/src/custom/schema-file.js'

const DOCS = fileURLToPath(new URL('../../../docs/src/content/docs/', import.meta.url))
const page = (p: string) => readFileSync(`${DOCS}${p}.md`, 'utf8')
// The deployment section is several pages (#645, #647): Deploy Vibase is the happy path, the edge cases are pages of their own.
const DEPLOYMENT = readdirSync(`${DOCS}deployment/`)
  .filter((f) => f.endsWith('.md') && f !== 'docs-site.md')
  .map((f) => `deployment/${f.slice(0, -3)}`)
const deployment = () => DEPLOYMENT.map((p) => ({ name: p, md: page(p) }))
/** Every deployment page's text, for a statement that may live on any of them. */
const allDeployment = () =>
  deployment()
    .map((d) => d.md)
    .join('\n')

interface Line {
  line: string
  heading: string
}

/** The shell lines of a page's ```bash blocks, continuations joined, each with the `##` heading it sits under. */
export function shellLines(md: string): Line[] {
  const out: Line[] = []
  let heading = ''
  let inBash = false
  let carry = ''
  for (const raw of md.split('\n')) {
    if (!inBash) {
      const h = /^##\s+(.*)$/.exec(raw)
      if (h) heading = h[1]!.trim()
      if (/^```(bash|sh)\s*$/.test(raw)) inBash = true
      continue
    }
    if (/^```\s*$/.test(raw)) {
      inBash = false
      continue
    }
    const t = raw.trim()
    if (t.endsWith('\\')) {
      carry += t.slice(0, -1).trim() + ' '
      continue
    }
    const full = (carry + t).trim()
    carry = ''
    if (full !== '' && !full.startsWith('#')) out.push({ line: full, heading })
  }
  return out
}

const stripEnv = (l: string) => l.replace(/^(?:[A-Z_][A-Z0-9_]*=\S+\s+)+/, '')
const flagsOf = (words: string[]) =>
  words.filter((w) => w.startsWith('--') && w.length > 2).map((w) => w.split('=')[0]!)

const SERVER_COMMANDS = [
  'init',
  'status',
  'upgrade',
  'redeploy',
  'setup',
  'owner-reset',
  'change-host',
  'button-install',
  'automations',
]
// [[DX956]] D6: a command outside a folder is refused before its parser runs, so the probe runs in a folder (its `vibase.json` is never read: the parser judges the flag first) that counts as the running package's own copy.
const PROBE_PACKAGE = '/nonexistent-package-dir'
const probeFolder = mkdtempSync(join(tmpdir(), 'dx961-probe-'))
writeFileSync(join(probeFolder, 'vibase.json'), '{}')
afterAll(() => rmSync(probeFolder, { recursive: true, force: true }))
const probes = new Map<string, Promise<boolean>>()
/** Does the shipped program accept this flag for this command? Asked of its own parser: the flag alone, and only "Unknown option" counts as no. */
function accepts(command: string, flag: string): Promise<boolean> {
  const key = `${command} ${flag}`
  if (!probes.has(key)) {
    probes.set(
      key,
      (async () => {
        if (command === 'setup') {
          try {
            checkSetupFlags([flag])
          } catch (e) {
            return !/Unknown option/.test(e instanceof Error ? e.message : '')
          }
          return true
        }
        const err: string[] = []
        await runInstance(
          [...command.split(' '), flag],
          { stdout: () => {}, stderr: (t) => void err.push(t), env: {} },
          PROBE_PACKAGE,
          { cwd: probeFolder, folderPackageDir: () => PROBE_PACKAGE },
        )
        return !/Unknown option/.test(err.join(''))
      })(),
    )
  }
  return probes.get(key)!
}

async function serverProblems(rest: string[], where: string): Promise<string[]> {
  const [command, ...args] = rest
  if (command === '--version' || command === '--help')
    return args.length ? [`${where}: ${command} takes no arguments`] : []
  if (!command || !SERVER_COMMANDS.includes(command))
    return [`${where}: "${command ?? ''}" is not a vibase-server command`]
  const out: string[] = []
  // `automations` takes a verb first: its flags belong to `deploy` or `remove`.
  const probed = command === 'automations' ? `automations ${args[0] ?? ''}` : command
  if (command === 'automations' && !['deploy', 'remove'].includes(args[0] ?? ''))
    return [`${where}: "automations ${args[0] ?? ''}" is not a vibase-server command`]
  for (const f of flagsOf(args))
    if (!(await accepts(probed, f))) out.push(`${where}: vibase-server ${probed} does not accept ${f}`)
  return out
}

let clientCommands: Promise<ReturnType<typeof deriveCommands>> | undefined
const derived = () =>
  (clientCommands ??= (async () => {
    const app = createApp({
      workspace: {},
      storage: () => ({
        kind: 'd1',
        organizationId: '00000000-0000-7000-8000-000000000000',
        authProvider: '',
        authOrgId: '',
        runtime: {
          dialect: 'd1',
          maxSetSize: 0,
          execute: async () => {
            throw new Error('no storage')
          },
        },
      }),
    } as never)
    const docs = []
    for (const s of SURFACES) docs.push({ source: s, doc: await (await app.request(openApiPath(s))).json() })
    return deriveCommands(mergeDocuments(docs))
  })())

const HAND = ['login', 'logout', 'config', 'events']
const flagNames = (text: string) => [...text.matchAll(/--([a-z][a-z-]*)/g)].map((m) => `--${m[1]}`)
async function clientProblems(rest: string[], where: string): Promise<string[]> {
  const words: string[] = []
  const flags = flagsOf(rest)
  const valued = new Set(['--server', '--profile', '--scope', '--data', '--output'])
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i]!
    if (w.startsWith('--')) {
      if (
        valued.has(w) ||
        (!['--api-key', '--version', '--help', '--refresh', '--all', '--follow'].includes(w) &&
          rest[i + 1] &&
          !rest[i + 1]!.startsWith('--') &&
          false)
      )
        i++
      continue
    }
    words.push(w)
  }
  const global = flagNames(GLOBAL_FLAGS).concat(
    RESERVED_FLAGS.map((r) => `--${r}`),
    ['--version'],
  )
  if (words.length === 0)
    return flags.every((f) => global.includes(f)) ? [] : [`${where}: unknown global flag in ${flags.join(' ')}`]
  const [first, second] = words as [string, string | undefined]
  if (HAND.includes(first)) {
    const row = HAND_COMMANDS.split('\n')
      .filter((l) => l.trim().startsWith(`vibase ${first}`))
      .join(' ')
    const allowed = [...flagNames(row), ...global]
    return flags.filter((f) => !allowed.includes(f)).map((f) => `${where}: vibase ${first} does not accept ${f}`)
  }
  const cmds = await derived()
  const cmd = cmds.find((c) => c.resource === first && c.action === second)
  if (!cmd) return [`${where}: "vibase ${first} ${second ?? ''}" is not a client command`]
  const allowed = [...cmd.flags.map((f) => `--${f.name}`), ...global]
  return flags
    .filter((f) => !allowed.includes(f))
    .map((f) => `${where}: vibase ${first} ${second} does not accept ${f}`)
}

/** Every problem of a page's shell lines. */
export async function pageProblems(md: string, name: string): Promise<string[]> {
  const out: string[] = []
  for (const { line, heading } of shellLines(md)) {
    const where = `${name} [${heading}] \`${line}\``
    const cmd = stripEnv(line)
    for (const t of line.match(/\S*\.tgz/g) ?? [])
      if (!/^\.\/vibase-(cli|server-d1)-<version>\.tgz$/.test(t))
        out.push(`${where}: tarball ${t} is not D2's name vibase-cli-<version>.tgz / vibase-server-d1-<version>.tgz`)
    if (
      /packages\/server-d1|setup:remote|db:migrate:remote|deploy:remote/.test(line) &&
      heading !== 'From source' &&
      !name.endsWith('from-source')
    )
      out.push(`${where}: the repository-script path belongs on the "Deploy from source" page`)
    let m: RegExpExecArray | null
    if ((m = /^npx @vibase\/server-d1@(\S+) (.*)$/.exec(cmd))) {
      if (m[1] !== '<version>') out.push(`${where}: the version must be the literal <version>`)
      out.push(...(await serverProblems(m[2]!.split(/\s+/), where)))
    } else if ((m = /^npx @vibase\/server-d1 (.*)$/.exec(cmd))) {
      // [[DX944]] D14: the unpinned form runs `init`, the one command that runs outside an instance folder (button-install is Cloudflare's own).
      if (!/^init\b/.test(m[1]!))
        out.push(`${where}: npx @vibase/server-d1 runs init only; every other command is npx vibase-server <command>`)
      out.push(...(await serverProblems(m[1]!.split(/\s+/), where)))
    } else if ((m = /^npx vibase-server (.*)$/.exec(cmd))) {
      if (/^init\b/.test(m[1]!))
        out.push(`${where}: init runs from npx @vibase/server-d1, outside the folder's own copy`)
      out.push(...(await serverProblems(m[1]!.split(/\s+/), where)))
    } else if ((m = /^npx --package \.\/vibase-server-d1-<version>\.tgz vibase-server (.*)$/.exec(cmd)))
      out.push(...(await serverProblems(m[1]!.split(/\s+/), where)))
    else if ((m = /^vibase-server (.*)$/.exec(cmd))) out.push(...(await serverProblems(m[1]!.split(/\s+/), where)))
    else if ((m = /^npm i(?:nstall)? -g (\S+)$/.exec(cmd)) && /server-d1/.test(m[1]!))
      // [[DX944]] D14: no page installs the server package globally: the folder pins it.
      out.push(`${where}: the server package is never installed globally (the instance folder pins it): ${m[1]}`)
    else if (/^npm i(?:nstall)? @vibase\/server-d1@<version>( --save-exact)?$/.test(cmd)) {
      // the one local install: bumping the folder's pin (the upgrade page)
    } else if (/vibase-server|@vibase\/server-d1/.test(cmd))
      out.push(`${where}: a line that names the server package but is not one of its forms`)
    else if ((m = /^npm i(?:nstall)? -g (\S+)$/.exec(cmd))) {
      if (!/^(@vibase\/cli@<version>|\.\/vibase-cli-<version>\.tgz)$/.test(m[1]!))
        out.push(`${where}: the client installs as @vibase/cli@<version> or ./vibase-cli-<version>.tgz`)
    } else if ((m = /^vibase (.*)$/.exec(cmd))) out.push(...(await clientProblems(m[1]!.split(/\s+/), where)))
    else if (/^pnpm vibase\b/.test(cmd)) out.push(`${where}: use the installed \`vibase\`, not \`pnpm vibase\``)
  }
  return out
}

const FENCE = '```'
const PAGES = ['getting-started/quickstart', ...DEPLOYMENT, 'guides/deploy-an-automation']

describe('the docs name only what the programs have (D20, P4)', () => {
  it.each(PAGES)('%s: every command line is a real command with real flags', async (p) => {
    expect(await pageProblems(page(p), p)).toEqual([])
  })
  it('the quickstart is "using Vibase": no vibase-server, wrangler or setup:remote, and the client install is there in both forms', () => {
    const q = page('getting-started/quickstart')
    for (const w of ['vibase-server', 'wrangler', 'setup:remote', '@vibase/server-d1']) expect(q).not.toContain(w)
    expect(q).toContain('npm i -g @vibase/cli@<version>')
    expect(q).toContain('npm i -g ./vibase-cli-<version>.tgz')
  })
  it('Deploy Vibase starts from a folder (npx init, then npx setup), no page installs the server package globally, and the tarball form, checked against SHA256SUMS, is on its own page; the other pages cover the rest', () => {
    const s = page('deployment/self-hosting')
    expect(s).toMatch(/^mkdir my-crm && cd my-crm\nnpx @vibase\/server-d1 init$/m)
    expect(s).toMatch(/^npx vibase-server setup$/m)
    expect(s).toMatch(/--dry-run/)
    for (const d of deployment()) expect(d.md, d.name).not.toMatch(/npm (i|install) -g [^\n]*server-d1/)
    // The folder flow: no bare `vibase-server` shell line is left on a deployment page (each is npx).
    for (const d of deployment())
      expect(
        shellLines(d.md).filter((l) => /^vibase-server /.test(l.line)),
        d.name,
      ).toEqual([])
    const t = page('deployment/release-tarball')
    expect(t).toContain(
      'npx --package ./vibase-server-d1-<version>.tgz vibase-server init --package ./vibase-server-d1-<version>.tgz',
    )
    expect(t).toMatch(/SHA256SUMS/)
    expect(t).toMatch(/instead of fetching the package from npm/i)
    expect(page('deployment/from-source')).toContain('pnpm -C packages/server-d1 setup:remote')
    for (const sub of ['setup', 'status', 'upgrade', 'redeploy', 'owner-reset', 'init'])
      expect(allDeployment(), sub).toMatch(
        sub === 'init' ? /^npx @vibase\/server-d1 init\b/m : new RegExp(`^npx vibase-server ${sub}\\b`, 'm'),
      )
    for (const w of ['vibase_role', 'device', 'dynamic client registration'])
      expect(page('deployment/clerk').toLowerCase()).toContain(w.toLowerCase())
  })
  it('names where versions are listed (the P5 ban on "Deploy to Cloudflare" is retired by OPS241 D12: the button exists)', () => {
    expect(page('getting-started/quickstart')).toMatch(/Releases page/)
  })

  it('DX944: attach is the page that replaced link: in the sidebar, and no page of the docs links /deployment/link/', () => {
    const nav = read('../../../docs/src/nav.mjs')
    expect(nav).toContain("slug: 'deployment/attach'")
    expect(nav).not.toContain('deployment/link')
    expect(DEPLOYMENT).toContain('deployment/attach')
    expect(DEPLOYMENT).not.toContain('deployment/link')
    const all = readdirSync(DOCS, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.md'))
    for (const f of all) expect(readFileSync(`${DOCS}${f}`, 'utf8'), f).not.toMatch(/\(\/deployment\/link\/?[)#]/)
    expect(read('../../../release/templates/server-d1-README.md')).not.toMatch(/vibase-server link\b/)
  })
  it('every deployment page is in the sidebar (src/nav.mjs), so llms.txt lists it too', () => {
    const nav = read('../../../docs/src/nav.mjs')
    for (const p of DEPLOYMENT) expect(nav, p).toContain(`slug: '${p}'`)
  })

  describe('mutations (the check must see a wrong line)', () => {
    const s = () => page('deployment/manual-setup')
    it('a misspelled flag (--secret-file) in manual-setup is reported', async () => {
      const bad = s().replace('--secrets-file', '--secret-file')
      expect(bad).not.toEqual(s())
      expect((await pageProblems(bad, 'manual-setup')).join('\n')).toMatch(/does not accept --secret-file/)
    })
    it('DX944: link is not a vibase-server command: a page that brings back `vibase-server link --worker x` is reported (the check sees it)', async () => {
      for (const line of ['vibase-server link --worker x', 'npx vibase-server link --worker x'])
        expect((await pageProblems(`## Attach\n\n${FENCE}bash\n${line}\n${FENCE}\n`, 'x')).join('\n'), line).toMatch(
          /"link" is not a vibase-server command/,
        )
      const attach = page('deployment/attach')
      const bad = attach.replace(
        'npx @vibase/server-d1 init --worker vb-mycompany --dry-run',
        'vibase-server link --worker vb-mycompany --dry-run',
      )
      expect(bad).not.toEqual(attach)
      expect((await pageProblems(bad, 'deployment/attach')).join('\n')).toMatch(/"link" is not a vibase-server command/)
    })
    it('DX944: a global install of the server package, init from the folder copy and a non-init npx @vibase/server-d1 command are reported', async () => {
      const md = (l: string) => `## X\n\n${FENCE}bash\n${l}\n${FENCE}\n`
      expect((await pageProblems(md('npm install -g @vibase/server-d1'), 'x')).join('\n')).toMatch(
        /never installed globally/,
      )
      expect((await pageProblems(md('npx vibase-server init'), 'x')).join('\n')).toMatch(
        /init runs from npx @vibase\/server-d1/,
      )
      expect((await pageProblems(md('npx @vibase/server-d1 status'), 'x')).join('\n')).toMatch(/runs init only/)
    })
    it('button-install is a vibase-server command: its flags are probed against the parser, a misspelled one is reported', async () => {
      const ok =
        '## Install\n\n```bash\nvibase-server button-install --dry-run\nvibase-server button-install --config ./wrangler.jsonc\n```\n'
      expect(await pageProblems(ok, 'x')).toEqual([])
      const bad = '## Install\n\n```bash\nvibase-server button-install --dryrun\n```\n'
      expect((await pageProblems(bad, 'x')).join('\n')).toMatch(/does not accept --dryrun/)
    })
    it('an unknown subcommand, a pinned version, a tarball of another name and a repo script outside "From source" are reported', async () => {
      const lines =
        '## Elsewhere\n\n```bash\nvibase-server frobnicate --env x\nnpx @vibase/server-d1@0.1.0 status --env x\nnpm i -g ./vibase-0.1.0.tgz\npnpm -C packages/server-d1 setup:remote -- --env x\nvibase contacts nope\n```\n'
      const p = (await pageProblems(lines, 'x')).join('\n')
      expect(p).toMatch(/"frobnicate" is not a vibase-server command/)
      expect(p).toMatch(/literal <version>/)
      expect(p).toMatch(/not D2's name/)
      expect(p).toMatch(/belongs on the "Deploy from source" page/)
      expect(p).toMatch(/"vibase contacts nope" is not a client command/)
    })
  })
})

// [[OPS306]] obligation 6 (D13, cycle 1's part): the install docs describe Better Auth as the default path and say what the program says.
const read = (url: string) => readFileSync(fileURLToPath(new URL(url, import.meta.url)), 'utf8')
// The docs' own caveat (Deploy Vibase, Before you start): said in the docs' words, not a program constant.
const FREE_PLAN = ["exceed the Free plan's 10 ms CPU limit", 'has not been measured on Cloudflare']
const has = (md: string, text: string) =>
  md.replace(/\s+/g, ' ').toLowerCase().includes(text.replace(/\s+/g, ' ').toLowerCase())
const setupLines = (md: string) =>
  shellLines(md).filter((l) => / setup(:remote)?( |$)/.test(l.line) || /setup:remote/.test(l.line))
const NON_CLERK = () => deployment().filter((d) => d.name !== 'deployment/clerk')

describe('the docs agree with the program on Better Auth (OPS306 D13)', () => {
  const s = () => page('deployment/self-hosting')
  it('self-hosting: the first setup command has no --auth clerk, and no setup command on any page but the Clerk page has it', () => {
    const lines = setupLines(s())
    expect(lines.length).toBeGreaterThan(0)
    expect(lines[0]!.line).not.toContain('--auth clerk')
    for (const d of NON_CLERK()) for (const l of setupLines(d.md)) expect(l.line, d.name).not.toContain('--auth clerk')
  })
  it('the Clerk page: every setup command carries --auth clerk, and there are some', () => {
    const lines = setupLines(page('deployment/clerk'))
    expect(lines.length).toBeGreaterThan(0)
    for (const l of lines) expect(l.line, l.heading).toContain('--auth clerk')
  })
  it('self-hosting: the Better Auth path is the page, no Clerk flag or key is on it and Clerk is a link in its closing list, and Clerk is not required to prepare', () => {
    const md = s()
    const heads = [...md.matchAll(/^##\s+(.*)$/gm)].map((m) => m[1]!)
    expect(heads.some((h) => /claim/i.test(h))).toBe(true)
    const [beforeMore, more] = md.split(/^## More$/m)
    expect(more, 'a More section').toBeDefined()
    expect(beforeMore).not.toMatch(/--auth clerk|CLERK_/)
    expect(more).toMatch(/\]\(\/deployment\/clerk\/\)/)
    expect(md.split(/^## Before you start$/m)[1]!.split(/^## /m)[0]).not.toMatch(/Clerk/)
  })
  it("the no-email statement is the program's constant (on the sign-in page), the Google redirect URI form is there, and Deploy Vibase has the Free-plan caveat", () => {
    const si = page('deployment/sign-in-and-email')
    expect(has(si, NO_EMAIL_STATEMENT)).toBe(true)
    expect(si).toContain('/auth/callback/google')
    for (const part of FREE_PLAN) expect(has(s(), part), part).toBe(true)
  })
  it('self-hosting names the owner invitation link printed once', () => {
    expect(s()).toMatch(/shown once|printed once/i)
  })
  it('the recover-owner page gives the command and says what it prints once (OPS307 D13)', () => {
    const body = page('deployment/recover-owner')
    expect(body).toContain('owner-reset --dry-run')
    expect(body).toMatch(/--email/)
    expect(has(body, 'reset link')).toBe(true)
    expect(has(body, 'invitation')).toBe(true)
    expect(has(body, 'printed once')).toBe(true)
    expect(has(body, 'Cloudflare credentials')).toBe(true)
    expect(body).toMatch(/--dry-run/)
  })
  it('the source path on the Deploy from source page carries the bootstrap --owner-reset command line, and no other page has one', () => {
    const lines = shellLines(page('deployment/from-source')).filter((l) => l.line.includes('--owner-reset'))
    expect(lines.length).toBeGreaterThan(0)
    for (const l of lines)
      expect(l.line).toContain(
        'CONFIRM_REMOTE=1 pnpm -C packages/server-d1 bootstrap -- --remote --env <name> --owner-reset',
      )
    for (const d of deployment().filter((x) => x.name !== 'deployment/from-source'))
      expect(
        shellLines(d.md).filter((l) => l.line.includes('bootstrap -- --remote')),
        d.name,
      ).toEqual([])
  })
  it('mutation: a docs page that quotes an edited statement is not the constant (the check sees the edit)', () => {
    const edited = NO_EMAIL_STATEMENT.replace('no self-service password reset', 'self-service password reset')
    expect(has(s(), edited)).toBe(false)
  })
})

// [[OPS308]] obligation 6 (D13, the workers.dev part): the docs, both usage lines and release:check's help assertions agree with the program.
describe('the docs and help agree with the program on workers.dev (OPS308 D13)', () => {
  const USAGE = '(--api-host <host> | --workers-dev)'
  /** [[OPS501]] D6: on `vibase-server setup` the pair is optional (a recorded host is the default); `setup:remote` still requires it. */
  const SERVER_USAGE = '[--api-host <host> | --workers-dev]'
  it("the domains page has the no-domain path with --workers-dev, the registration flag as the operator's one-time step, and the move section with its consequences", () => {
    const md = page('deployment/domains')
    expect(md).toMatch(/vibase-server setup --workers-dev /)
    expect(has(md, '--register-workers-subdomain')).toBe(true)
    expect(has(md, 'one-time')).toBe(true)
    const heads = [...md.matchAll(/^##\s+(.*)$/gm)].map((m) => m[1]!)
    expect(heads.some((h) => /move to a custom domain/i.test(h))).toBe(true)
    const body = md.split(/^##\s+Move to a custom domain.*$/im)[1] ?? ''
    expect(body).toMatch(/vibase-server change-host --api-host \S+/)
    for (const w of ['sign in again', 'vibase login', 'reconnect', 'redirect URI']) expect(has(body, w), w).toBe(true)
    expect(body.length).toBeGreaterThan(0)
  })
  it("both usage lines and the setup:remote header name the pair; release:check's help assertion requires it and sees an edited line", () => {
    expect(INSTANCE_HELP).toContain(`vibase-server setup ${SERVER_USAGE}`)
    expect(read('../setup-remote.ts')).toContain(USAGE)
    expect(serverHelpProblems(INSTANCE_HELP)).toEqual([])
    expect(
      serverHelpProblems(
        INSTANCE_HELP.replace(`vibase-server setup ${SERVER_USAGE}`, 'vibase-server setup --api-host <host>'),
      ),
    ).toEqual([`setup ${SERVER_USAGE} ... [--dry-run] [--yes]`])
    expect(
      serverHelpProblems(INSTANCE_HELP.replace('vibase.json and an empty vibase.schema.json', 'secrets file')),
    ).toEqual(['init writes vibase.json, the empty schema file and the secrets file'])
  })
  it('OPS487 D8: release:check needs both `upgrade [--dry-run]` and `redeploy [--dry-run]`, and rejects an `upgrade ... [--rollback]` line', () => {
    expect(serverHelpProblems(INSTANCE_HELP)).toEqual([])
    expect(serverHelpProblems(INSTANCE_HELP.replace('vibase-server redeploy [--dry-run]', 'x'))).toEqual([
      'redeploy [--dry-run] [--yes] [--schema <path>]',
    ])
    expect(serverHelpProblems(INSTANCE_HELP.replace('vibase-server upgrade [--dry-run]', 'x'))).toEqual([
      'upgrade [--dry-run] [--yes] (no --rollback)',
    ])
    expect(
      serverHelpProblems(INSTANCE_HELP.replace('upgrade [--dry-run]', 'upgrade [--dry-run] [--rollback]')),
    ).toEqual(['upgrade [--dry-run] [--yes] (no --rollback)'])
  })
  it('the setup usage line of the program (printed on a refusal) names the pair', async () => {
    const { runSetup } = await import('./setup.js')
    const err: string[] = []
    await runSetup(['--env', 'x', '--bogus'], { out: () => {}, err: (l: string) => void err.push(l) } as never)
    expect(err.join('\n')).toContain(SERVER_USAGE)
  })
})

describe('OPS493 D6, D7: vibase-server lines carry no CONFIRM_REMOTE; the :remote lines keep it', () => {
  const server = /vibase-server|@vibase\/server-d1@|vibase-server-d1-/
  const offenders = (md: string) =>
    md
      .split('\n')
      .filter((l) => /CONFIRM_REMOTE/.test(l) && server.test(l) && !/:remote|bootstrap -- --remote|pnpm -C/.test(l))
  it('no deployment page has a vibase-server line naming CONFIRM_REMOTE, the :remote lines on the source page still do, and the question is explained', () => {
    for (const d of deployment()) expect(offenders(d.md), d.name).toEqual([])
    expect(page('deployment/from-source')).toMatch(/CONFIRM_REMOTE=1 pnpm -C packages\/server-d1 setup:remote/)
    const md = page('deployment/manual-setup')
    expect(md).toMatch(/proceed\? \[Y\/n\]/)
    expect(md).toMatch(/--yes/)
  })
  it('the server README template: no CONFIRM_REMOTE at all, and it names the question and --yes', () => {
    const md = read('../../../release/templates/server-d1-README.md')
    expect(md).not.toMatch(/CONFIRM_REMOTE/)
    expect(md).toMatch(/proceed\? \[Y\/n\]/)
    expect(md).toMatch(/--yes/)
  })
  it('mutation: a vibase-server line with CONFIRM_REMOTE=1 is an offender', () => {
    expect(offenders('CONFIRM_REMOTE=1 npx @vibase/server-d1@<version> setup --env x')).toHaveLength(1)
    expect(offenders('CONFIRM_REMOTE=1 pnpm -C packages/server-d1 setup:remote -- --env x')).toEqual([])
  })
})

// [[OPS496]] D7: setup's verify goes through the Cloudflare API and reads `/health` once; no page claims a wait or a retried read for `vibase-server setup`.
describe('OPS496: the verify description', () => {
  const pages = (): [string, string][] => [
    ['the deployment pages', allDeployment()],
    ['the server README template', read('../../../release/templates/server-d1-README.md')],
  ]
  it.each([0, 1])('page %i: no 300 s, five minute or retries claim about verify', (i) => {
    const [name, md] = pages()[i]!
    expect(md, name).not.toMatch(/300\s?s\b|five minute|verify retries|retries inside/i)
  })
  it('Deploy Vibase names the not-reachable-yet verify outcome as a DNS wait', () => {
    // The page no longer describes the verify's API checks and its single /health read (trimmed in #647); it must not contradict them.
    const md = page('deployment/self-hosting')
    expect(md).toMatch(/not reachable yet/)
    expect(md).toMatch(/DNS/)
  })
})

describe('OPS494 D8: init in the help and the docs', () => {
  it('the help lists init first, in at most five lines, and the Secrets footer mentions it', () => {
    const lines = INSTANCE_HELP.split('\n')
    const at = lines.findIndex((l) => l.startsWith('  vibase-server init'))
    expect(at).toBeGreaterThan(-1)
    expect(lines.findIndex((l) => l.startsWith('  vibase-server status'))).toBeGreaterThan(at)
    let end = at
    while (lines[end] !== '') end++
    expect(end - at).toBeLessThanOrEqual(5)
    expect(lines.find((l) => l.startsWith('Secrets:'))).toMatch(/init/)
    expect(serverHelpProblems(INSTANCE_HELP)).toEqual([])
  })
  it.each([
    [
      'the server README template',
      () => read('../../../release/templates/server-d1-README.md'),
      /^npx @vibase\/server-d1 init$/m,
    ],
    ['self-hosting', () => page('deployment/self-hosting'), /^npx @vibase\/server-d1 init$/m],
    ['manual-setup', () => page('deployment/manual-setup'), /npx @vibase\/server-d1 init --env/],
  ])('%s gives the vibase-server init command', (_n, md, re) => {
    expect(md()).toMatch(re)
  })
  const RECIPE = '../../../../knowledge/recipes/deploy-a-new-instance.md'
  it.skipIf(!existsSync(fileURLToPath(new URL(RECIPE, import.meta.url))))(
    "the recipe's step 4 uses vibase-server init",
    () => {
      const md = read(RECIPE)
      const step4 = md.slice(md.indexOf('## 4.'), md.indexOf('## 5.'))
      expect(step4).toMatch(/vibase-server init/)
    },
  )
})

// [[OPS501]] D7: init writes the settings file, and the short form is what the docs and the help show next.
describe('OPS501 D7: the short form in the help and the docs', () => {
  it('the help: init says it writes the folder files and the secrets file, and setup reads vibase.json after it; at most five init lines', () => {
    const lines = INSTANCE_HELP.split('\n')
    const at = lines.findIndex((l) => l.startsWith('  vibase-server init'))
    let end = at
    while (lines[end] !== '') end++
    expect(end - at).toBeLessThanOrEqual(5)
    expect(lines.slice(at, end).join('\n')).toMatch(/vibase\.json and an empty vibase\.schema\.json.*secrets file/s)
    expect(lines.slice(at, end).join('\n')).toMatch(/setup then reads host, provider and owner email from vibase\.json/)
  })
  it('the server README template: the setup line is the short form and the init paragraph names the settings file', () => {
    const md = read('../../../release/templates/server-d1-README.md')
    expect(md).toMatch(/\nnpx vibase-server setup \[--dry-run\]\n/)
    expect(md).toMatch(/writes `vibase\.json` \(the API host, the auth provider and the owner email/)
  })
  it("self-hosting: init writes vibase.json into the folder and the secrets file; manual-setup says the host, provider and owner email come from the folder's vibase.json", () => {
    const md = page('deployment/self-hosting')
    expect(md).toMatch(/`vibase\.json`: the instance's settings/)
    expect(md).toMatch(/`vibase\.schema\.json`: the instance's \[custom objects and fields\]/)
    expect(md).toMatch(/the secrets file, `~\/\.config\/vibase\/instances\/<name>\.env`/)
    expect(page('deployment/manual-setup')).toMatch(/come from that file/)
  })
  const RECIPE = '../../../../knowledge/recipes/deploy-a-new-instance.md'
  it.skipIf(!existsSync(fileURLToPath(new URL(RECIPE, import.meta.url))))(
    "the recipe's steps 4 and 5 use the short form",
    () => {
      const md = read(RECIPE)
      const step4 = md.slice(md.indexOf('## 4.'), md.indexOf('## 5.'))
      expect(step4).toMatch(/stage: "init"/)
      expect(step4).toMatch(/`setup --env <env>` command it prints/)
      expect(md.slice(md.indexOf('## 5.'))).toMatch(/\nvs setup --env <env> --dry-run\n/)
    },
  )
})

// [[CORE569]]: every schema-file sample in the docs (a fenced json block or an inline `{...}` span with `"version": 1`) is a file the shipped parser accepts.
describe('the schema-file samples in the docs parse', () => {
  const samples = (md: string): string[] => [
    ...[...md.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]!),
    ...[...md.matchAll(/`(\{[^`]*\})`/g)].map((m) => m[1]!),
  ]
  it('guides/schema has samples, and all parse', () => {
    const found = samples(page('guides/schema')).filter((s) => /"version"\s*:\s*1/.test(s))
    expect(found.length).toBeGreaterThan(0)
    for (const s of found) expect(() => parseSchemaFile(s), s).not.toThrow()
  })
  it.each(DEPLOYMENT)('%s: any schema sample on it parses', (p) => {
    for (const s of samples(page(p)).filter((x) => /"version"\s*:\s*1/.test(x)))
      expect(() => parseSchemaFile(s), s).not.toThrow()
  })
})

// [[OPS757]] ([[OPS723]] D11, P3, P4): the docs say `vibase-server setup` installs, or resumes an unfinished install, and refuses once there is an owner or a custom schema; every job a re-run once did names its own command.
describe('OPS757: setup installs only, in the docs', () => {
  const readmeText = () => read('../../../release/templates/server-d1-README.md')
  const selfHostingText = () => page('deployment/self-hosting')
  const everything = (): { name: string; md: string }[] => [
    ...[...PAGES, 'guides/webhooks', 'guides/schema'].map((p) => ({ name: p, md: page(p) })),
    { name: 'server README template', md: readmeText() },
  ]
  it.each([
    ['self-hosting', selfHostingText],
    ['manual-setup', () => page('deployment/manual-setup')],
    ['the server README template', readmeText],
  ])(
    '%s: setup installs or resumes an unfinished install, and refuses once there is an owner or a custom schema',
    (_n, md) => {
      expect(md()).toMatch(/installs[^.]*unfinished install/)
      expect(md()).toMatch(/refuses[^.]*owner or a custom schema/)
    },
  )
  it('no doc line or sentence gives vibase-server setup the --change-host flag; change-host is the command', () => {
    for (const { name, md } of everything())
      for (const m of md.matchAll(/vibase-server setup[^\n`]*--change-host/g)) expect.fail(`${name}: ${m[0]}`)
    expect(page('deployment/domains')).toMatch(/vibase-server change-host --api-host/)
  })
  it('mutation: a changed line given the refused flag is an offender (the scan sees it)', () => {
    expect('vibase-server setup --env a --api-host b --change-host').toMatch(/vibase-server setup[^\n`]*--change-host/)
  })
  it('no vibase-server page tells a reader to re-run setup, run it again or rerun it (the install and resume pages say what resumes)', () => {
    const offenders: string[] = []
    for (const { name, md } of everything()) {
      if (name === 'deployment/from-source') continue // setup:remote's own re-runs (D9)
      for (const l of md.split('\n'))
        if (
          /re-?run|run (the same command|setup|it) again|run setup\b[^.]*\balso\b|also run setup/i.test(l) &&
          /setup/i.test(l) &&
          !/accepts a re-run only before|resum|unfinished|stops at|stopped at|named step|fails?\b/i.test(l)
        )
          offenders.push(`${name}: ${l.slice(0, 120)}`)
    }
    expect(offenders).toEqual([])
  })
  it('the webhooks page does not send a Clerk instance to setup: a customer Clerk instance has no command for the scope catalog (P3)', () => {
    const md = page('guides/webhooks')
    expect(md).not.toMatch(/also run setup/)
    expect(md).toMatch(/Clerk[^.]*no command[^.]*scope catalog/)
  })
  it('sign-in-and-email: Gmail on --auth none is set at install only, the owner sets it in /app/accounts otherwise, and no step tells a later setup to put values back (P4)', () => {
    const md = page('deployment/sign-in-and-email')
    expect(md).toMatch(/--auth none[^.]*at install only/)
    expect(md).not.toMatch(/a later `setup`/)
    expect(md).toMatch(/\/app\/accounts/)
  })
  it('the clerk page: a failed scope check at install is resumed by the same command only before an owner signs in, and the catalog after an upgrade has no command', () => {
    const md = page('deployment/clerk')
    expect(md).toMatch(/before (the first owner signs in|an owner)/)
    expect(md).toMatch(/no command[^.]*scope catalog/)
  })
  it('the upgrade page names how the webhook scopes reach a Clerk catalog: it does not (no command)', () => {
    expect(page('deployment/upgrade')).not.toMatch(/run setup/i)
  })
})

// [[DX995]] group 7 ([[DX992]] D13): the Deploy an automation page tells what the command does.
describe('DX995: the Deploy an automation page', () => {
  const md = () => page('guides/deploy-an-automation')
  it('its commands are real (the PAGES check above covers it) and it has them', async () => {
    expect(await pageProblems(md(), 'guides/deploy-an-automation')).toEqual([])
    expect(md()).toContain('npx vibase-server automations deploy')
    expect(md()).toContain('npx vibase-server automations remove')
  })
  it('a bad flag on an automations line is an offender (the scan sees it)', async () => {
    expect(await pageProblems('```bash\nnpx vibase-server automations deploy --nope\n```\n', 'x')).not.toEqual([])
    expect(await pageProblems('```bash\nnpx vibase-server automations bogus\n```\n', 'x')).not.toEqual([])
  })
  it('states the leftover-file refusal, that remove disables and never deletes the agent, and the authority it needs', () => {
    expect(md()).toMatch(/A plain `deploy` then refuses[^.]*delete the file, or deploy it again with `--adopt/)
    expect(md()).toMatch(/disables the agent \(it never deletes it/)
    expect(md()).toContain('agents:write')
    expect(md()).toContain('webhooks:write')
    expect(md()).toContain('deployed.json')
  })
  it('states that the file must declare events:read and that deploy refuses without it (DX992 D15)', () => {
    expect(md()).toMatch(/The scopes the file must declare/)
    expect(md()).toMatch(/Vibase delivers an event to an agent only when the agent holds `events:read`/)
    expect(md()).toMatch(/refuses a file whose `scopes` lack it \(exit 2, before any change\)/)
    expect(md()).toMatch(/read scope of each event type in `on`/)
  })
  it('the guides link each other and the webhooks guide points to the page', () => {
    expect(page('guides/webhooks')).toContain('/guides/deploy-an-automation/')
    expect(page('guides/write-an-automation')).toContain('/guides/deploy-an-automation/')
    expect(md()).toContain('/guides/write-an-automation/')
  })
})
