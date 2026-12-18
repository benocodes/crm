// [[OPS210]] D8 items (2), (4), (5), (9) as functions over a package directory: the exact file lists of D3, the package.json fields, the versions, the client's purity
// and the `exports` of D23 (a). `release:check` calls them on the extracted and the installed packages; here each guard is shown refusing its fault.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'jsonc-parser'
import { RUNTIME_DEPENDENCIES, sources } from './fixtures.js'
import {
  CLIENT_MARKERS,
  assertClientLayout,
  assertCommit,
  assertExportsResolve,
  assertServerLayout,
  clientProblems,
  SERVER_APP_ASSETS,
  SERVER_UI_ASSETS,
  serverProblems,
} from './layout.js'
import { stageClient, stageServer } from './stage.js'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  dirs.push(d)
  return d
}
const put = (dir: string, f: string, text: string) => {
  mkdirSync(dirname(join(dir, f)), { recursive: true })
  writeFileSync(join(dir, f), text)
}
const editJson = (file: string, f: (o: Record<string, any>) => void) => {
  const o = JSON.parse(readFileSync(file, 'utf8'))
  f(o)
  writeFileSync(file, JSON.stringify(o, null, 2))
}
function client() {
  const s = sources()
  dirs.push(s.root)
  const dir = tmp('ops240-client-')
  stageClient({ ...s, outDir: dir })
  return { dir, s }
}
function server() {
  const s = sources()
  dirs.push(s.root)
  const dir = tmp('ops240-server-')
  stageServer({ ...s, outDir: dir })
  return { dir, s }
}

describe('D8 (2), (4), (5): the client package', () => {
  it('a clean client passes', () => {
    const { dir, s } = client()
    expect(clientProblems(dir, s.version)).toEqual([])
    expect(() => assertClientLayout(dir, s.version)).not.toThrow()
  })
  it('an extra file is refused by name (the exact list of D3)', () => {
    const { dir, s } = client()
    put(dir, 'cli/extra.js', 'x')
    expect(clientProblems(dir, s.version).join('\n')).toContain('cli/extra.js')
    expect(() => assertClientLayout(dir, s.version)).toThrow(/cli\/extra\.js/)
  })
  it('a missing file is refused by name', () => {
    const { dir, s } = client()
    unlinkSync(join(dir, 'LICENSE'))
    expect(() => assertClientLayout(dir, s.version)).toThrow(/LICENSE/)
  })
  it('a release.json in the client is refused (it deploys nothing)', () => {
    const { dir, s } = client()
    put(dir, 'release.json', '{}')
    expect(() => assertClientLayout(dir, s.version)).toThrow(/release\.json/)
  })
  it.each([
    ['dependencies', { wrangler: '4.149.0' }],
    ['dependencies', { left: '1.0.0' }],
    ['optionalDependencies', { x: '1.0.0' }],
    ['peerDependencies', { x: '1.0.0' }],
  ])('a %s entry in the client package.json is refused', (key, value) => {
    const { dir, s } = client()
    editJson(join(dir, 'package.json'), (o) => {
      o[key as string] = value
    })
    expect(() => assertClientLayout(dir, s.version)).toThrow(new RegExp(String(key)))
  })
  it('an empty dependencies object is allowed (absent or empty)', () => {
    const { dir, s } = client()
    editJson(join(dir, 'package.json'), (o) => {
      o.dependencies = {}
    })
    expect(clientProblems(dir, s.version)).toEqual([])
  })
  it.each(CLIENT_MARKERS)('an instance marker %s in cli/vibase.js is refused', (marker) => {
    const { dir, s } = client()
    writeFileSync(
      join(dir, 'cli', 'vibase.js'),
      `${readFileSync(join(dir, 'cli', 'vibase.js'), 'utf8')}\n// ${marker}\n`,
    )
    expect(() => assertClientLayout(dir, s.version)).toThrow(new RegExp(marker.replace(/[.]/g, '\\.')))
  })
  it('the markers are strings only the instance entry carries, and never the redirect text', () => {
    expect(CLIENT_MARKERS).toContain('ops.init_deployment')
    for (const m of CLIENT_MARKERS)
      expect(
        'in an empty folder run npx @vibase/server-d1@1.2.3 init, then in that folder npx vibase-server <command> …',
      ).not.toContain(m)
  })
  it('a wrong name, version, bin or access is refused', () => {
    for (const [key, v] of [
      ['name', 'vibase'],
      ['version', '9.9.9'],
      ['bin', { vibase: 'cli/other.js' }],
      ['publishConfig', { access: 'restricted' }],
    ] as const) {
      const { dir, s } = client()
      editJson(join(dir, 'package.json'), (o) => {
        o[key] = v
      })
      expect(() => assertClientLayout(dir, s.version), key).toThrow(new RegExp(key))
    }
  })
})

describe('D8 (2), (3), (4), (9): the server package', () => {
  it('a clean server passes', () => {
    const { dir, s } = server()
    expect(serverProblems(dir, s.version)).toEqual([])
    expect(() => assertServerLayout(dir, s.version)).not.toThrow()
  })
  it('an extra root file, a client in the server, an asset outside assets/ui and assets/app, a connect page (UI476) and a migration release.json does not list are each refused by name', () => {
    for (const f of [
      'notes.txt',
      'cli/vibase.js',
      'assets/other/x.js',
      'assets/connect/index.html',
      'assets/connect/connect.js',
      'migrations/0003_c.sql',
      'control-migrations/0003_e.sql',
      'worker/core.js.map',
    ]) {
      const { dir, s } = server()
      put(dir, f, 'x')
      expect(() => assertServerLayout(dir, s.version), f).toThrow(new RegExp(f.replace(/[.]/g, '\\.')))
    }
  })
  it('UI246 D2: a server package without one of the page assets is refused by name; assets/assets/ui/ files are allowed, other asset directories still are not', () => {
    for (const f of ['assets/assets/ui/index.html', 'assets/assets/ui/app.js', 'assets/assets/ui/ui.css']) {
      const { dir, s } = server()
      unlinkSync(join(dir, f))
      expect(() => assertServerLayout(dir, s.version), f).toThrow(new RegExp(`${f.replace(/[.]/g, '\\.')}.*missing`))
    }
    const { dir, s } = server()
    put(dir, 'assets/assets/ui/extra.js', 'x')
    expect(serverProblems(dir, s.version)).toEqual([])
    put(dir, 'assets/assets/uix/y.js', 'x')
    expect(() => assertServerLayout(dir, s.version)).toThrow(/assets\/uix\/y\.js/)
  })
  it('UI504 D3: the old layout (assets/ui/, assets/app/) is refused by name, and the constants name assets/assets/<bundle>/ only', () => {
    for (const f of [...SERVER_UI_ASSETS, ...SERVER_APP_ASSETS]) expect(f).toMatch(/^assets\/assets\/(ui|app)\//)
    for (const f of ['assets/ui/app.js', 'assets/app/app.js']) {
      const { dir, s } = server()
      put(dir, f, 'x')
      expect(() => assertServerLayout(dir, s.version), f).toThrow(new RegExp(`${f.replace(/[.]/g, '\\.')}.*extra`))
    }
  })
  it('UI460 D6: a server package without one of the app assets is refused by name; assets/app/ files are allowed, assets/appx/ is not', () => {
    for (const f of ['assets/assets/app/index.html', 'assets/assets/app/app.js', 'assets/assets/app/app.css']) {
      const { dir, s } = server()
      unlinkSync(join(dir, f))
      expect(() => assertServerLayout(dir, s.version), f).toThrow(new RegExp(`${f.replace(/[.]/g, '\\.')}.*missing`))
    }
    const { dir, s } = server()
    put(dir, 'assets/assets/app/extra.js', 'x')
    expect(serverProblems(dir, s.version)).toEqual([])
    put(dir, 'assets/assets/appx/y.js', 'x')
    expect(() => assertServerLayout(dir, s.version)).toThrow(/assets\/appx\/y\.js/)
  })
  it("DX958 D3: a staged package missing one skill's SKILL.md is refused naming it; a complete one passes; a stray file under skills/ is refused", () => {
    const SKILLS = ['alpha', 'beta']
    const ok = server()
    expect(serverProblems(ok.dir, ok.s.version, SKILLS)).toEqual([])
    expect(() => assertServerLayout(ok.dir, ok.s.version, SKILLS)).not.toThrow()
    for (const n of SKILLS) {
      const { dir, s } = server()
      unlinkSync(join(dir, 'skills', n, 'SKILL.md'))
      expect(() => assertServerLayout(dir, s.version, SKILLS), n).toThrow(new RegExp(`skills/${n}/SKILL\\.md.*missing`))
    }
    // a skill the repository has and the package lacks entirely
    const gone = server()
    rmSync(join(gone.dir, 'skills', 'beta'), { recursive: true })
    expect(() => assertServerLayout(gone.dir, gone.s.version, SKILLS)).toThrow(/skills\/beta\/SKILL\.md.*missing/)
    // a loose file outside any skill folder, and the README the build does not copy
    for (const f of ['skills/README.md', 'skills/notes.txt']) {
      const { dir, s } = server()
      put(dir, f, 'x')
      expect(() => assertServerLayout(dir, s.version, SKILLS), f).toThrow(
        new RegExp(`${f.replace(/[.]/g, '\\.')}.*extra`),
      )
    }
    // a skill folder holding only a reference file is not a skill
    const half = server()
    put(half.dir, 'skills/gamma/notes.md', 'x')
    expect(() => assertServerLayout(half.dir, half.s.version, SKILLS)).toThrow(/skills\/gamma\/SKILL\.md.*missing/)
  })
  it('a base config without the nodejs_compat flag is refused by name (CORE243 D2: a deploy with node: imports and no flag fails only remotely)', () => {
    for (const flags of [undefined, [], ['some_other_flag']]) {
      const { dir, s } = server()
      const base = parse(readFileSync(join(dir, 'wrangler.base.jsonc'), 'utf8')) as Record<string, unknown>
      expect(base.compatibility_flags).toEqual(['nodejs_compat', 'global_fetch_strictly_public'])
      if (flags === undefined) delete base.compatibility_flags
      else base.compatibility_flags = flags
      writeFileSync(join(dir, 'wrangler.base.jsonc'), JSON.stringify(base))
      expect(() => assertServerLayout(dir, s.version), JSON.stringify(flags)).toThrow(/nodejs_compat/)
    }
  })
  it('CORE543 P7: a core.js that does not import vibase.schema.json by that exact name is refused (a hashed name would break the deploy that stages the module)', () => {
    for (const text of [
      'export default {}\n',
      'import e from "./33783e073d7cdea258fd1d873ca8c61ac8604cc1-vibase.schema.json";\nexport default { e }\n',
      'import e from "./other.json";\nexport default { e }\n',
    ]) {
      const { dir, s } = server()
      put(dir, 'worker/core.js', text)
      expect(() => assertServerLayout(dir, s.version), text).toThrow(/vibase\.schema\.json/)
    }
    const { dir, s } = server()
    expect(serverProblems(dir, s.version)).toEqual([])
  })
  it('CHN1068 D6: the bundleable core exports createInstanceWorker, both Workflow classes, connectorWorkflow and a default, and imports only the schema module, cloudflare:* and node:*', () => {
    const { dir, s } = server()
    expect(serverProblems(dir, s.version)).toEqual([])
    const good = readFileSync(join(dir, 'worker', 'core.js'), 'utf8')
    for (const [text, re] of [
      [good.replace('createInstanceWorker, ', ''), /does not export createInstanceWorker/],
      [good.replace('GmailSyncWorkflow, ', ''), /does not export GmailSyncWorkflow/],
      [good.replace('JobWorkflow, ', ''), /does not export JobWorkflow/],
      [good.replace('connectorWorkflow, ', ''), /does not export connectorWorkflow/],
      [good.replace(', core_default as default', ''), /does not export default/],
      [`import { x } from "kysely";\n${good}`, /imports kysely/],
      [`import "left-pad";\n${good}`, /imports left-pad/],
    ] as const) {
      put(dir, 'worker/core.js', text)
      expect(() => assertServerLayout(dir, s.version), re.source).toThrow(re)
    }
    put(dir, 'worker/core.js', `import { w } from "cloudflare:workers";\nimport { c } from "node:crypto";\n${good}`)
    expect(serverProblems(dir, s.version)).toEqual([])
  })
  it('CHN1068 D6 absence mutation: the package carries no worker/worker.js, and one staged again is refused as extra', () => {
    const { dir, s } = server()
    expect(existsSync(join(dir, 'worker', 'worker.js'))).toBe(false)
    put(dir, 'worker/worker.js', 'export default {}\n')
    expect(() => assertServerLayout(dir, s.version)).toThrow(/worker\/worker\.js is not in the package's list/)
  })
  it('a missing worker, base config or release.json is refused by name', () => {
    for (const f of [
      'worker/core.js',
      'worker/vibase.schema.schema.json',
      'wrangler.base.jsonc',
      'release.json',
      'cli/server.js',
    ]) {
      const { dir, s } = server()
      unlinkSync(join(dir, f))
      expect(() => assertServerLayout(dir, s.version), f).toThrow(new RegExp(f.replace(/[.]/g, '\\.')))
    }
  })
  it('a server version unequal to the product version is refused, in package.json and in release.json', () => {
    const a = server()
    editJson(join(a.dir, 'package.json'), (o) => {
      o.version = '0.2.0'
    })
    expect(() => assertServerLayout(a.dir, a.s.version)).toThrow(/version/)
    const b = server()
    editJson(join(b.dir, 'release.json'), (o) => {
      o.version = '0.2.0'
    })
    expect(() => assertServerLayout(b.dir, b.s.version)).toThrow(/version/)
  })
  it('a release.json that does not name @vibase/server-d1 is refused', () => {
    const { dir, s } = server()
    editJson(join(dir, 'release.json'), (o) => {
      o.name = 'vibase'
    })
    expect(() => assertServerLayout(dir, s.version)).toThrow(/@vibase\/server-d1/)
  })
  it('the server layout accepts exactly cross-spawn, validate-npm-package-name, wrangler and @vibase/cli at the release version; @vibase/cli missing or at another version is refused (AGT1045 D8)', () => {
    const { dir, s } = server()
    expect(() => assertServerLayout(dir, s.version)).not.toThrow()
    const deps = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies
    expect(Object.keys(deps).sort()).toEqual(['@vibase/cli', 'cross-spawn', 'validate-npm-package-name', 'wrangler'])
    expect(deps['@vibase/cli']).toBe(s.version)
    for (const change of [
      (d: Record<string, string>) => void delete d['@vibase/cli'],
      (d: Record<string, string>) => void (d['@vibase/cli'] = '0.0.1'),
      (d: Record<string, string>) => void (d['@vibase/cli'] = `^${s.version}`),
    ]) {
      const b = server()
      editJson(join(b.dir, 'package.json'), (o) => change(o.dependencies))
      expect(() => assertServerLayout(b.dir, b.s.version)).toThrow(/@vibase\/cli/)
    }
  })
  it('dependencies other than wrangler (equal to release.json) and the two runtime dependencies, each exact, are refused (DX961)', () => {
    const ok = { wrangler: '4.149.0', '@vibase/cli': '0.1.0', ...RUNTIME_DEPENDENCIES }
    for (const deps of [
      { ...ok, wrangler: '^4.149.0' },
      { ...ok, left: '1.0.0' },
      { ...ok, wrangler: '4.0.0' },
      { ...ok, 'cross-spawn': '^7.0.6' },
      { wrangler: '4.149.0' },
      { 'cross-spawn': '7.0.6', wrangler: '4.149.0' },
      {},
    ]) {
      const { dir, s } = server()
      editJson(join(dir, 'package.json'), (o) => {
        o.dependencies = deps
      })
      expect(() => assertServerLayout(dir, s.version), JSON.stringify(deps)).toThrow(/dependencies/)
    }
  })
  it('an exports entry that names a file the package does not ship is refused by entry', () => {
    const { dir, s } = server()
    editJson(join(dir, 'package.json'), (o) => {
      o.exports['./core'] = './worker/missing.js'
    })
    expect(() => assertServerLayout(dir, s.version)).toThrow(/\.\/core/)
  })
  it('a missing exports key (a changed set) is refused', () => {
    const { dir, s } = server()
    editJson(join(dir, 'package.json'), (o) => {
      delete o.exports['./release.json']
    })
    expect(() => assertServerLayout(dir, s.version)).toThrow(/exports/)
  })
})

describe('D8 (9): every exports entry resolves from a consumer directory', () => {
  const consumer = (mutate?: (o: Record<string, any>) => void) => {
    const { dir, s } = server()
    if (mutate) editJson(join(dir, 'package.json'), mutate)
    const root = tmp('ops240-consumer-')
    cpSync(dir, join(root, 'node_modules', '@vibase', 'server-d1'), { recursive: true })
    return { root, s }
  }
  it('resolves each entry (a pattern through one real file) to a file inside the installed package', () => {
    const { root } = consumer()
    const got = assertExportsResolve(root)
    expect(got.map((g) => g.entry)).toEqual([
      './core',
      './wrangler.base.jsonc',
      './release.json',
      './migrations/*',
      './control-migrations/*',
      './assets/*',
      './package.json',
    ])
    for (const g of got) expect(g.resolved).toContain(join('node_modules', '@vibase', 'server-d1'))
  })
  it('refuses an entry whose target is not shipped (Node says so)', () => {
    const { root } = consumer((o) => {
      o.exports['./core'] = './worker/missing.js'
    })
    expect(() => assertExportsResolve(root)).toThrow(/\.\/core/)
  })
  it('refuses a pattern that matches no shipped file', () => {
    const { root } = consumer((o) => {
      o.exports['./assets/*'] = './nowhere/*'
    })
    expect(() => assertExportsResolve(root)).toThrow(/\.\/assets\/\*/)
  })
})

describe("D8 (4): the commit is the build's", () => {
  it('accepts a 40-hex sha and the -dirty form, refuses anything else', () => {
    expect(() => assertCommit('a'.repeat(40))).not.toThrow()
    expect(() => assertCommit(`${'b'.repeat(40)}-dirty`)).not.toThrow()
    for (const bad of ['abc1234', '', 'main', `${'a'.repeat(40)}-wip`])
      expect(() => assertCommit(bad), bad).toThrow(/commit/)
  })
})
