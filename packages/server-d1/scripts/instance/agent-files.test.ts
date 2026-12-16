// [[DX958]] groups 1 to 3 ([[DX958]] D4, D5): what `init` writes for the agent (`AGENTS.md`, `CLAUDE.md`, the `package.json` keys), per mode, and that the text is static with one writer.
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_SKILLS } from './agent-files.js'
import { SKILLS_PREPARE, SKILLS_VERSION } from './folder-package.js'
import { runInit } from './init.js'
import { cleanup, makeWorld, validSettings, type World } from './test-kit.js'

afterEach(() => cleanup())

const ARGS = [
  '--env',
  'demo',
  '--api-host',
  'api.demo.invalid',
  '--owner-email',
  'o@x.com',
  '--auth',
  'none',
  '--email',
  'none',
  '--yes',
]
const mk = (o: Parameters<typeof makeWorld>[0] = {}) => makeWorld({ settings: null, secretsMode: null, ...o })
const read = (w: World, f: string) => readFileSync(join(w.folder, f), 'utf8')
const listing = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()
const REPO = new URL('../../../../', import.meta.url)

/** `--from` world: an old record for `demo` in the config's instances folder. */
function mover(w: World) {
  const source = join(w.config, 'vibase', 'instances', 'demo.json')
  mkdirSync(join(w.config, 'vibase', 'instances'), { recursive: true })
  writeFileSync(source, `${JSON.stringify({ version: 1, ...validSettings() }, null, 2)}\n`)
  return source
}
const MODES: { name: string; run: (w: World) => Promise<number> }[] = [
  { name: 'new instance', run: (w) => runInit(ARGS, w.deps) },
  {
    name: '--from',
    run: (w) => (mover(w), runInit(['--from', 'demo', '--yes'], w.deps)),
  },
]

describe('1. a new instance’s agent files and package.json keys', () => {
  for (const pm of ['npm', 'pnpm'] as const) {
    it(`${pm}: AGENTS.md, CLAUDE.md (@AGENTS.md), the exact skills version and the prepare line`, async () => {
      const w = mk({ processEnv: { npm_config_user_agent: `${pm}/10.0.0 node/v22` } })
      expect(await runInit(ARGS, w.deps), w.all()).toBe(0)
      expect(read(w, 'CLAUDE.md')).toBe('@AGENTS.md\n')
      expect(read(w, 'AGENTS.md').length).toBeGreaterThan(200)
      const pkg = JSON.parse(read(w, 'package.json'))
      expect(pkg.devDependencies).toEqual({ skills: SKILLS_VERSION })
      expect(SKILLS_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
      expect(pkg.scripts).toEqual({ prepare: 'skills sync -a claude-code -a codex --copy -y --no-frozen-lockfile' })
      expect(SKILLS_PREPARE).toBe('skills sync -a claude-code -a codex --copy -y --no-frozen-lockfile')
      if (pm === 'pnpm') expect(pkg.pnpm.onlyBuiltDependencies).toEqual(['esbuild', 'workerd'])
      else expect(pkg).not.toHaveProperty('pnpm')
    })
  }
})

describe('2. per mode (matrix)', () => {
  for (const m of MODES) {
    it(`${m.name}: writes all four; the wrote lines and the plan name AGENTS.md and CLAUDE.md`, async () => {
      const w = mk()
      expect(await m.run(w), w.all()).toBe(0)
      expect(listing(w.folder)).toEqual([
        '.gitignore',
        'AGENTS.md',
        'CLAUDE.md',
        'package.json',
        'vibase.json',
        'vibase.schema.json',
      ])
      const out = w.out.join('\n')
      expect(out).toMatch(/will write .*AGENTS\.md/)
      expect(out).toMatch(/will write .*CLAUDE\.md/)
      expect(out).toMatch(/^wrote .*AGENTS\.md$/m)
      expect(out).toMatch(/^wrote .*CLAUDE\.md$/m)
    })
    it(`${m.name}: an AGENTS.md and a CLAUDE.md of the person's stay byte-identical and are not named as written`, async () => {
      const w = mk()
      writeFileSync(join(w.folder, 'AGENTS.md'), 'mine\n')
      writeFileSync(join(w.folder, 'CLAUDE.md'), 'also mine\n')
      expect(await m.run(w), w.all()).toBe(0)
      expect(read(w, 'AGENTS.md')).toBe('mine\n')
      expect(read(w, 'CLAUDE.md')).toBe('also mine\n')
      expect(w.out.join('\n')).not.toMatch(/AGENTS\.md|CLAUDE\.md/)
    })
    it(`${m.name}: a declined prompt lists them in the plan and writes nothing`, async () => {
      const w = mk({ terminal: true, answers: ['n'] })
      const argv = m.name === 'new instance' ? ARGS.filter((a) => a !== '--yes') : (mover(w), ['--from', 'demo'])
      const code = await runInit(argv, w.deps)
      expect(code, w.all()).toBe(0)
      expect(w.out.join('\n')).toMatch(/will write .*AGENTS\.md/)
      expect(listing(w.folder)).toEqual([])
    })
    it(`${m.name}: a failure after the writes began removes the agent files with the rest`, async () => {
      const w = mk()
      if (m.name === '--from') mover(w)
      // a dangling link where CLAUDE.md goes: nothing "exists", the exclusive create fails
      symlinkSync(join(w.folder, 'nowhere'), join(w.folder, 'CLAUDE.md'))
      await expect(m.run(w)).rejects.toThrow()
      expect(listing(w.folder)).toEqual(['CLAUDE.md'])
    })
  }
  it('the second-machine path writes none and changes no file', async () => {
    const w = mk({ settings: validSettings(), folderPackage: () => null })
    writeFileSync(join(w.folder, 'package.json'), JSON.stringify({ dependencies: { '@vibase/server-d1': '0.5.0' } }))
    const before = listing(w.folder)
    const bytes = before.map((f) => read(w, f))
    await runInit([], w.deps)
    expect(listing(w.folder)).toEqual(before)
    expect(before.map((f) => read(w, f))).toEqual(bytes)
    expect(existsSync(join(w.folder, 'AGENTS.md'))).toBe(false)
  })
})

describe('3. AGENTS.md is static and has one writer', () => {
  it('two inits with different env, host and pin give byte-identical AGENTS.md', async () => {
    const a = mk()
    expect(await runInit(ARGS, a.deps)).toBe(0)
    const b = mk()
    const other = ARGS.map((x) => (x === 'demo' ? 'zzz-other' : x === 'api.demo.invalid' ? 'crm.other.invalid' : x))
    expect(await runInit([...other, '--package', '9.9.9'], b.deps)).toBe(0)
    expect(read(a, 'AGENTS.md')).toBe(read(b, 'AGENTS.md'))
    expect(read(a, 'AGENTS.md')).not.toMatch(/demo|zzz-other|api\.demo|crm\.other|9\.9\.9/)
  })
  it('every skill it names is a skills/<name>/SKILL.md in the repository, and it names no other vibase- skill', async () => {
    const w = mk()
    await runInit(ARGS, w.deps)
    const text = read(w, 'AGENTS.md')
    expect(AGENT_SKILLS.length).toBeGreaterThan(0)
    for (const s of AGENT_SKILLS) {
      expect(text).toContain(`\`${s}\``)
      expect(existsSync(new URL(`skills/${s}/SKILL.md`, REPO)), s).toBe(true)
    }
    const named = [...text.matchAll(/`(vibase-[a-z-]+)`/g)].map((m) => m[1]).filter((n) => n !== 'vibase-server')
    for (const n of named) expect(AGENT_SKILLS, n).toContain(n)
  })
  it('the four parts are there: what the folder is, whose login, deploy only on request, never', async () => {
    const w = mk()
    await runInit(ARGS, w.deps)
    const t = read(w, 'AGENTS.md')
    for (const needle of [
      'vibase.json',
      'vibase.schema.json',
      'vibase me get',
      'vibase login',
      'never sign in',
      'redeploy',
      // [[OPS1047]] group 8 (D11): the folder is deployed with `deploy`, from a committed tree.
      'commit it, then run `npx vibase-server deploy`',
      '--allow-dirty',
      'only when the person asks',
      'automations deploy',
      'automations remove <name>',
      "deploy the folder's automations too",
      'commit',
      '.env',
      'wrangler.jsonc',
      'skills-lock.json',
    ])
      expect(t, needle).toContain(needle)
  })
  it('DX995 D13: the automations line sits under "Changing the instance", a new folder gets it, and an existing AGENTS.md is never rewritten by init', async () => {
    const a = mk()
    expect(await runInit(ARGS, a.deps)).toBe(0)
    const text = read(a, 'AGENTS.md')
    const section = text.slice(text.indexOf('## Changing the instance'), text.indexOf('## Never'))
    expect(section).toMatch(/automations\/.*automations deploy.*automations remove <name>.*only when the person asks/s)
    // [[DX1054]] D13: the folder is one Worker, so `automations deploy` takes no name.
    expect(section).not.toMatch(/automations deploy \[<name>/)
    const b = mk()
    writeFileSync(join(b.folder, 'AGENTS.md'), 'mine\n')
    expect(await runInit(ARGS, b.deps)).toBe(0)
    expect(read(b, 'AGENTS.md')).toBe('mine\n')
  })
  it('no module in scripts/instance but the agent-files writer names AGENTS.md or CLAUDE.md', () => {
    const dir = new URL('./', import.meta.url)
    const hits = readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'test-kit.ts')
      .filter((f) => /AGENTS\.md|CLAUDE\.md/.test(readFileSync(new URL(f, dir), 'utf8')))
    expect(hits).toEqual(['agent-files.ts'])
  })
})
