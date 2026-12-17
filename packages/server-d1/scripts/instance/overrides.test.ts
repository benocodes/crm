// [[OPS927]] C1 groups 1 to 5: the key check, the merge, the default, wrangler's reading of the result, and that no deploy path builds its own config.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'jsonc-parser'
import { unstable_readConfig } from 'wrangler'
import { generateConfig, withGeneratedConfig } from './config.js'
import { OVERRIDABLE_KEYS, VIBASE_OWNED_KEYS, checkOverrides, parseOverrides } from './overrides.js'
import { parseSettings } from './settings.js'
import { cleanup, mkTmp, stagedPackage, validSettings } from './test-kit.js'
import { InstanceRefusal } from './types.js'

afterEach(cleanup)
const settings = () => parseSettings(JSON.stringify(validSettings()), '/s.json')
const paths = {
  worker: '/pkg/worker/core.js',
  assets: '/pkg/assets',
  migrations: '/pkg/migrations',
  controlMigrations: '/pkg/control-migrations',
}
const base = () => parse(readFileSync(join(stagedPackage().dir, 'wrangler.base.jsonc'), 'utf8')) as Record<string, any>
const gen = (overrides?: Record<string, unknown>) => generateConfig(base(), settings(), paths, overrides)

describe('1. the key check', () => {
  it('the allowlist is the four keys', () => {
    expect([...OVERRIDABLE_KEYS].sort()).toEqual(['limits', 'logpush', 'observability', 'tail_consumers'])
  })
  it.each([
    ['a Vibase-owned key', { vars: { A: 'b' } }, /vars.*Vibase-owned/s],
    ['an unknown key', { frobnicate: 1 }, /frobnicate.*not an overridable key.*observability/s],
    ['env', { env: {} }, /env.*not an overridable key/s],
  ])('%s is refused naming the key and the reason', (_n, obj, needle) => {
    expect(() => checkOverrides(obj, 'wrangler.overrides.jsonc')).toThrow(InstanceRefusal)
    expect(() => checkOverrides(obj, 'wrangler.overrides.jsonc')).toThrow(needle)
  })
  it.each([
    ['unparsable', '{ "limits": '],
    ['an array', '[1]'],
    ['a string', '"x"'],
  ])('a file that is %s is refused naming the file', (_n, text) => {
    expect(() => parseOverrides(text, '/x/wrangler.overrides.jsonc')).toThrow(InstanceRefusal)
    expect(() => parseOverrides(text, '/x/wrangler.overrides.jsonc')).toThrow(
      /wrangler\.overrides\.jsonc.*JSONC object/s,
    )
  })
  it('all four keys pass, and comments and trailing commas parse', () => {
    const text =
      '// mine\n{ "observability": { "enabled": false, }, "logpush": true, "tail_consumers": [{"service":"t"}], "limits": {"cpu_ms": 50}, }'
    const o = parseOverrides(text, 'f')
    expect(Object.keys(o).sort()).toEqual(['limits', 'logpush', 'observability', 'tail_consumers'])
    expect(checkOverrides({}, 'f')).toEqual({})
  })
  it('every generated key outside the allowlist is Vibase-owned, and refused with that reason', () => {
    const owned = Object.keys(gen()).filter((k) => !OVERRIDABLE_KEYS.includes(k))
    expect(owned.length).toBeGreaterThan(0)
    for (const k of owned) {
      expect(VIBASE_OWNED_KEYS, k).toContain(k)
      expect(() => checkOverrides({ [k]: 1 }, 'f'), k).toThrow(/Vibase-owned/)
    }
  })
  it('generateConfig refuses an off-list key itself', () => {
    expect(() => gen({ vars: {} })).toThrow(/vars/)
  })
})

describe('2. the merge', () => {
  it('an override replaces the key whole, on limits and on tail_consumers', () => {
    const c = gen({ limits: { cpu_ms: 30 }, tail_consumers: [{ service: 'tail' }] })
    expect(c.limits).toEqual({ cpu_ms: 30 })
    expect(c.tail_consumers).toEqual([{ service: 'tail' }])
  })
  it('keys not overridden are byte-equal to the config without overrides', () => {
    const { limits: _l, ...withKey } = gen({ limits: { cpu_ms: 30 } })
    const { limits: _m, ...without } = gen()
    expect(JSON.stringify(withKey)).toBe(JSON.stringify(without))
  })
  it('missing overrides equal empty overrides', () => {
    expect(JSON.stringify(gen(undefined))).toBe(JSON.stringify(gen({})))
  })
})

describe('3. the default', () => {
  it('carries observability enabled with nothing else', () => {
    expect(gen().observability).toEqual({ enabled: true })
  })
  it('an override replaces it whole, with no leaked sub-field', () => {
    expect(gen({ observability: { enabled: false } }).observability).toEqual({ enabled: false })
    expect(gen({ observability: { logs: { head_sampling_rate: 0.5 } } }).observability).toEqual({
      logs: { head_sampling_rate: 0.5 },
    })
  })
})

describe("4. wrangler's own reader accepts the result", () => {
  const read = (overrides?: Record<string, unknown>) => {
    const pkg = stagedPackage()
    return withGeneratedConfig({ packageDir: pkg.dir, settings: settings(), tmpRoot: mkTmp(), overrides }, (p) =>
      unstable_readConfig({ config: p }),
    )
  }
  it('with the default alone', () => {
    const c = read()
    expect(c.observability).toEqual({ enabled: true })
  })
  it('with all four keys overridden', () => {
    const c = read({
      observability: { enabled: true, head_sampling_rate: 0.1 },
      logpush: true,
      tail_consumers: [{ service: 'my-tail' }],
      limits: { cpu_ms: 100 },
    })
    expect(c.observability).toEqual({ enabled: true, head_sampling_rate: 0.1 })
    expect(c.logpush).toBe(true)
    expect(c.tail_consumers).toEqual([{ service: 'my-tail' }])
    expect(c.limits).toEqual({ cpu_ms: 100 })
  })
})

describe('5. no deploy path bypasses the generated config', () => {
  const sources = readdirSync(__dirname).filter((f) => f.endsWith('.ts') && !f.includes('.test.') && !f.includes('kit'))
  it('only config.ts writes a wrangler config; every other module gets one from withGeneratedConfig', () => {
    for (const f of sources) {
      // [[OPS927]] D6: `committed-config.ts` writes the folder's committed `wrangler.jsonc`, which is not a deploy input (deploys keep the per-run config).
      if (f === 'config.ts' || f === 'committed-config.ts') continue
      const text = readFileSync(join(__dirname, f), 'utf8')
      expect(text, f).not.toMatch(/writeFileSync\([^)]*wrangler\.jsonc/)
      expect(text, f).not.toMatch(/JSON\.stringify\(config/)
    }
  })
  it('every module that runs `deploy` builds its config through withGeneratedConfig(Async)', () => {
    // `worker-build.ts` only bundles (`deploy --dry-run --outdir`, uploads nothing) and writes the build's own config in the build cache ([[CHN1068]] D6).
    const deployers = sources
      .filter((f) => f !== 'worker-build.ts')
      .filter((f) => /['"]deploy['"]|deployArgs\(/.test(readFileSync(join(__dirname, f), 'utf8')))
    expect(deployers.length).toBeGreaterThan(0)
    for (const f of deployers) {
      if (f === 'config.ts') continue
      expect(readFileSync(join(__dirname, f), 'utf8'), f).toMatch(/withGeneratedConfig(Async)?\(/)
    }
  })
  it('the written per-run config carries the default', () => {
    const pkg = stagedPackage()
    withGeneratedConfig({ packageDir: pkg.dir, settings: settings(), tmpRoot: mkTmp() }, (p) => {
      expect((parse(readFileSync(p, 'utf8')) as any).observability).toEqual({ enabled: true })
    })
  })
})
