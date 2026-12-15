// [[OPS784]] groups 1, 3 and 5: the template's source rules (D10, P1, P2), its staging with the pin, and the check's template step.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'jsonc-parser'
import { OVERRIDABLE_KEYS } from '../../server-d1/scripts/instance/overrides.js'
import { EMPTY_SCHEMA_FILE } from '../../server-d1/scripts/instance/schema-file.js'
import { ReleaseRefusal } from './errors.js'
import {
  assertStagedTemplate,
  stageTemplate,
  stagedTemplateDir,
  TEMPLATE_FILES,
  TEMPLATE_SOURCE_PIN,
  templateProblems,
} from './template.js'

const SOURCE = new URL('../template', import.meta.url).pathname
const BASE = readFileSync(new URL('../../server-d1/wrangler.jsonc', import.meta.url), 'utf8')
const rules = (pin = TEMPLATE_SOURCE_PIN, baseConfigText = BASE) => ({
  pin,
  baseConfigText,
  emptySchemaFile: EMPTY_SCHEMA_FILE,
  overridableKeys: OVERRIDABLE_KEYS,
})
const roots: string[] = []
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  roots.push(d)
  return d
}
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
})
/** A copy of the source, with one file rewritten. */
function copy(edit?: (file: string, text: string) => string): string {
  const d = tmp('ops784-src-')
  cpSync(SOURCE, d, { recursive: true })
  if (edit)
    for (const f of readdirSync(d)) {
      const p = join(d, f)
      writeFileSync(p, edit(f, readFileSync(p, 'utf8')))
    }
  return d
}
const problemsOf = (d: string, r = rules()) => templateProblems(d, r).join('\n')

describe('group 1: the source holds D10, P1, P2', () => {
  it('the source has exactly the six files and no problem', () => {
    expect([...TEMPLATE_FILES].sort()).toEqual([
      '.gitignore',
      'README.md',
      'package.json',
      'vibase.schema.json',
      'wrangler.jsonc',
      'wrangler.overrides.jsonc',
    ])
    expect(readdirSync(SOURCE).sort()).toEqual([...TEMPLATE_FILES].sort())
    expect(templateProblems(SOURCE, rules())).toEqual([])
  })
  it('an extra or a missing file is named', () => {
    const d = copy()
    writeFileSync(join(d, '.dev.vars'), 'x')
    expect(problemsOf(d)).toMatch(/\.dev\.vars/)
    rmSync(join(d, 'README.md'))
    expect(problemsOf(d)).toMatch(/README\.md/)
  })
  it('a vars block is refused', () => {
    const d = copy((f, t) => (f === 'wrangler.jsonc' ? t.replace(/\{\s*"name"/, '{ "vars": { "A": "b" }, "name"') : t))
    expect(problemsOf(d)).toMatch(/vars/)
  })
  it.each(['workflows', 'routes', 'triggers'])('a %s block is refused', (key) => {
    const d = copy((f, t) => (f === 'wrangler.jsonc' ? t.replace(/\{\s*"name"/, `{ "${key}": [], "name"`) : t))
    expect(problemsOf(d)).toMatch(new RegExp(key))
  })
  it('OPS1047 group 6 (D10): a previews block is refused, so wrangler preview cannot deploy a Preview of an instance', () => {
    const d = copy((f, t) =>
      f === 'wrangler.jsonc' ? t.replace(/\{\s*"name"/, '{ "previews": { "workers_dev": true }, "name"') : t,
    )
    expect(problemsOf(d)).toMatch(/previews/)
  })
  it('OPS1047 group 6 (D10): the source runs deploy, says push-to-deploy, previews off and the production branch, and no longer says only installs', () => {
    const pkg = JSON.parse(readFileSync(join(SOURCE, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
      description: string
    }
    expect(pkg.scripts).toEqual({ deploy: 'vibase-server deploy' })
    expect(pkg.description).not.toMatch(/installs the instance/)
    const readme = readFileSync(join(SOURCE, 'README.md'), 'utf8')
    for (const needle of [
      'push',
      'vibase.schema.json',
      'automations/',
      'VIBASE_PRODUCTION_BRANCH',
      'preview builds',
      'transactional_email',
      'npx vibase-server deploy',
    ])
      expect(readme, needle).toContain(needle)
    expect(readme).not.toMatch(/Disconnect|attach a folder/i)
    expect(readFileSync(join(SOURCE, 'wrangler.jsonc'), 'utf8')).toContain('vibase-server deploy')
  })
  it('a database_id is refused', () => {
    const d = copy((f, t) =>
      f === 'wrangler.jsonc'
        ? t.replace('"database_name": "vibase-crm"', '"database_name": "vibase-crm", "database_id": "x"')
        : t,
    )
    expect(problemsOf(d)).toMatch(/database_id/)
  })
  it('a migrations_dir is refused', () => {
    const d = copy((f, t) =>
      f === 'wrangler.jsonc'
        ? t.replace('"database_name": "vibase-crm"', '"database_name": "vibase-crm", "migrations_dir": "m"')
        : t,
    )
    expect(problemsOf(d)).toMatch(/migrations_dir/)
  })
  it('P1: a changed Worker name, database name, bucket name or main is named', () => {
    for (const [from, to, needle] of [
      ['"name": "vibase"', '"name": "vb"', /name/],
      ['"vibase-control"', '"vibase-x"', /vibase-control/],
      ['"vibase-bodies"', '"vibase-x"', /vibase-bodies/],
      ['node_modules/@vibase/server-d1/worker/worker.js', 'src/worker.ts', /main/],
    ] as const) {
      const d = copy((f, t) => (f === 'wrangler.jsonc' ? t.replace(from, to) : t))
      expect(problemsOf(d), from).toMatch(needle)
    }
  })
  it('workers_dev and preview_urls are pinned', () => {
    expect(
      problemsOf(
        copy((f, t) => (f === 'wrangler.jsonc' ? t.replace(/"workers_dev": true/, '"workers_dev": false') : t)),
      ),
    ).toMatch(/workers_dev/)
    expect(
      problemsOf(
        copy((f, t) => (f === 'wrangler.jsonc' ? t.replace(/"preview_urls": false/, '"preview_urls": true') : t)),
      ),
    ).toMatch(/preview_urls/)
  })
  it('scripts.deploy changed, or a build script added, is refused', () => {
    const edit = (fn: (p: any) => void) =>
      copy((f, t) => {
        if (f !== 'package.json') return t
        const p = JSON.parse(t)
        fn(p)
        return JSON.stringify(p, null, 2)
      })
    expect(problemsOf(edit((p) => (p.scripts.deploy = 'vibase-server setup')))).toMatch(/scripts\.deploy/)
    expect(problemsOf(edit((p) => (p.scripts.build = 'tsc')))).toMatch(/build/)
    expect(problemsOf(edit((p) => (p.private = false)))).toMatch(/private/)
    expect(problemsOf(edit((p) => (p.dependencies.wrangler = '4.0.0')))).toMatch(/dependenc/)
    expect(problemsOf(edit((p) => (p.engines.node = '>=20')))).toMatch(/engines/)
    expect(problemsOf(edit((p) => delete p.cloudflare.bindings.BODIES))).toMatch(/cloudflare\.bindings/)
  })
  it('the pin must equal the one the rules name (the source holds 0.0.0)', () => {
    expect(problemsOf(SOURCE, rules('0.3.2'))).toMatch(/0\.3\.2/)
  })
  it('the compatibility settings equal the base config: a date bump there turns it red', () => {
    expect(
      problemsOf(
        SOURCE,
        rules(
          TEMPLATE_SOURCE_PIN,
          BASE.replace('"compatibility_date": "2026-07-30"', '"compatibility_date": "2099-01-01"'),
        ),
      ),
    ).toMatch(/compatibility_date/)
    expect(
      problemsOf(
        SOURCE,
        rules(
          TEMPLATE_SOURCE_PIN,
          BASE.replace('"global_fetch_strictly_public"]', '"global_fetch_strictly_public", "x"]'),
        ),
      ),
    ).toMatch(/compatibility_flags/)
  })
  it('binding names equal the base config: a base binding the template lacks is named', () => {
    expect(
      problemsOf(SOURCE, rules(TEMPLATE_SOURCE_PIN, BASE.replace('"binding": "BODIES"', '"binding": "FILES"'))),
    ).toMatch(/BODIES|FILES/)
  })
  it('vibase.schema.json is byte-equal to the empty schema file', () => {
    expect(readFileSync(join(SOURCE, 'vibase.schema.json'), 'utf8')).toBe(EMPTY_SCHEMA_FILE)
    expect(problemsOf(copy((f, t) => (f === 'vibase.schema.json' ? t.trim() : t)))).toMatch(/vibase\.schema\.json/)
  })
  it('P4: the README says it is a template and points at the docs', () => {
    const readme = readFileSync(join(SOURCE, 'README.md'), 'utf8')
    expect(readme).toContain('This repository is a template.')
    expect(readme).toContain('https://docs.vibase.ai')
  })
})

describe('group 3: staging writes the pin and nothing else changes', () => {
  const stage = (version = '0.3.2', srcDir = SOURCE, outDir = join(tmp('ops784-out-'), 'template')) => {
    stageTemplate({ srcDir, outDir, version, databaseIds: [] })
    return outDir
  }
  it('the staged copy passes the rules with the pin equal to the version', () => {
    expect(templateProblems(stage(), rules('0.3.2'))).toEqual([])
    expect(JSON.parse(readFileSync(join(stage(), 'package.json'), 'utf8')).dependencies).toEqual({
      '@vibase/server-d1': '0.3.2',
    })
  })
  it('its other files are byte-equal to the source, and the source is unchanged', () => {
    const before = readFileSync(join(SOURCE, 'package.json'), 'utf8')
    const out = stage()
    for (const f of TEMPLATE_FILES.filter((f) => f !== 'package.json'))
      expect(readFileSync(join(out, f), 'utf8')).toBe(readFileSync(join(SOURCE, f), 'utf8'))
    expect(readFileSync(join(SOURCE, 'package.json'), 'utf8')).toBe(before)
    expect(JSON.parse(before).dependencies['@vibase/server-d1']).toBe('0.0.0')
  })
  it('a stale staged copy is replaced', () => {
    const out = join(tmp('ops784-out-'), 'template')
    mkdirSync(out)
    writeFileSync(join(out, 'stale.txt'), 'old')
    stage('0.3.2', SOURCE, out)
    expect(existsSync(join(out, 'stale.txt'))).toBe(false)
    expect(readdirSync(out).sort()).toEqual([...TEMPLATE_FILES].sort())
  })
  it('a forbidden file planted in the source refuses the build', () => {
    const d = copy()
    writeFileSync(join(d, '.dev.vars'), 'x')
    expect(() => stage('0.3.2', d)).toThrow(ReleaseRefusal)
    const d2 = copy((f, t) => (f === 'README.md' ? `${t}\nsk_test_abc\n` : t))
    expect(() => stage('0.3.2', d2)).toThrow(/sk_test_/)
  })
})

describe('group 5: the check refuses a bad staged template', () => {
  const staged = (edit?: (f: string, t: string) => string) => {
    const out = join(tmp('ops784-out-'), 'template')
    stageTemplate({ srcDir: SOURCE, outDir: out, version: '0.3.2', databaseIds: [] })
    if (edit) for (const f of readdirSync(out)) writeFileSync(join(out, f), edit(f, readFileSync(join(out, f), 'utf8')))
    return out
  }
  const r = { baseConfigText: BASE, emptySchemaFile: EMPTY_SCHEMA_FILE, overridableKeys: OVERRIDABLE_KEYS }
  it('a good staged template passes', () => {
    expect(() => assertStagedTemplate(staged(), '0.3.2', r)).not.toThrow()
  })
  it('template/ missing beside the server tarball is refused, naming it', () => {
    const dist = tmp('ops784-dist-')
    expect(() => stagedTemplateDir(join(dist, 'vibase-server-d1-0.3.2.tgz'))).toThrow(/template/)
    mkdirSync(join(dist, 'template'))
    expect(stagedTemplateDir(join(dist, 'vibase-server-d1-0.3.2.tgz'))).toBe(join(dist, 'template'))
  })
  it('a pin that is not the version is refused', () => {
    expect(() =>
      assertStagedTemplate(
        staged((f, t) => (f === 'package.json' ? t.replace('0.3.2', '0.0.0') : t)),
        '0.3.2',
        r,
      ),
    ).toThrow(/0\.3\.2/)
  })
  it('scripts.deploy as button-install (the old script) is refused (OPS1047 D10)', () => {
    expect(() =>
      assertStagedTemplate(
        staged((f, t) =>
          f === 'package.json' ? t.replace('vibase-server deploy', 'vibase-server button-install') : t,
        ),
        '0.3.2',
        r,
      ),
    ).toThrow(/scripts\.deploy must be exactly vibase-server deploy/)
  })
  it('scripts.deploy altered is refused', () => {
    expect(() =>
      assertStagedTemplate(
        staged((f, t) => (f === 'package.json' ? t.replace('vibase-server deploy', 'vibase-server setup') : t)),
        '0.3.2',
        r,
      ),
    ).toThrow(/scripts\.deploy/)
  })
})

describe('OPS927 C1 group 7: the overrides file in the template, one definition of the allowlist', () => {
  const withOverrides = (text: string) => copy((f, t) => (f === 'wrangler.overrides.jsonc' ? text : t))
  it('the source carries the file, as {} under a comment naming the four keys', () => {
    const text = readFileSync(join(SOURCE, 'wrangler.overrides.jsonc'), 'utf8')
    expect(parse(text)).toEqual({})
    for (const k of OVERRIDABLE_KEYS) expect(text).toContain(k)
  })
  it('an unparsable overrides file is refused naming the file', () => {
    expect(problemsOf(withOverrides('{ "limits": '))).toMatch(/wrangler\.overrides\.jsonc.*JSONC object/)
  })
  it('a non-object overrides file is refused naming the file', () => {
    expect(problemsOf(withOverrides('[]'))).toMatch(/wrangler\.overrides\.jsonc.*JSONC object/)
  })
  it('an off-list key is refused naming the file and the key', () => {
    expect(problemsOf(withOverrides('{ "vars": {} }'))).toMatch(/wrangler\.overrides\.jsonc.*vars/)
  })
  it('all four allowlisted keys are accepted', () => {
    const text = '{ "observability": {}, "logpush": true, "tail_consumers": [], "limits": {} }'
    expect(problemsOf(withOverrides(text))).toBe('')
  })
  it('the staged copy carries the file', () => {
    const out = join(tmp('ops927-out-'), 'template')
    stageTemplate({ srcDir: SOURCE, outDir: out, version: '0.3.2', databaseIds: [] })
    expect(readFileSync(join(out, 'wrangler.overrides.jsonc'), 'utf8')).toBe(
      readFileSync(join(SOURCE, 'wrangler.overrides.jsonc'), 'utf8'),
    )
  })
  it('the allowlist is the rules input, not a copy: a key added to the input is accepted, one removed is refused', () => {
    const d = withOverrides('{ "placement": {} }')
    expect(problemsOf(d)).toMatch(/placement/)
    expect(templateProblems(d, { ...rules(), overridableKeys: [...OVERRIDABLE_KEYS, 'placement'] })).toEqual([])
    expect(templateProblems(withOverrides('{ "limits": {} }'), { ...rules(), overridableKeys: [] }).join('\n')).toMatch(
      /limits/,
    )
  })
  it('the four key names are defined in the server constant only (grep, classified)', () => {
    const src = readFileSync(new URL('./template.ts', import.meta.url), 'utf8')
    for (const k of ['logpush', 'tail_consumers', 'limits']) expect(src).not.toMatch(new RegExp(`\\b${k}\\b`))
  })
})

describe('DX968 D10: the template configures no email (the button turns it on through the attached folder)', () => {
  it('no file of the template has a send_email binding or an AUTH_EMAIL_FROM variable', () => {
    for (const f of TEMPLATE_FILES) {
      const text = readFileSync(join(SOURCE, f), 'utf8')
      expect(text, f).not.toMatch(/send_email|AUTH_EMAIL_FROM/)
    }
  })
})
