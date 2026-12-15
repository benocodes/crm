import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { WorkflowEntrypoint } from 'cloudflare:workers'
import * as dealStage from '../src/deal-stage.js'
import * as replyToInbound from '../src/reply-to-inbound.js'
import * as worker from '../src/worker.js'

// DX997 group 4: each automation file is what DX992's reader accepts (DX991 D9), and the example's entry re-exports exactly the declaration and the class.
const chainReaches = (value: unknown): boolean => {
  for (
    let p = typeof value === 'function' ? Object.getPrototypeOf((value as { prototype: object }).prototype) : null;
    p;
    p = Object.getPrototypeOf(p)
  )
    if (p === WorkflowEntrypoint.prototype) return true
  return false
}

describe.each([
  ['src/reply-to-inbound.ts', replyToInbound, 'ReplyToInbound'],
  ['src/deal-stage.ts', dealStage, 'FollowUpStrategicDeal'],
])('%s loads under the cloudflare stubs', (_file, module, className) => {
  it('its default export carries kind, version, on and scopes as plain data', () => {
    const d = module.default as unknown as { kind: unknown; version: unknown; on: unknown; scopes: unknown }
    expect(d.kind).toBe('vibase.automation')
    expect(d.version).toBe(1)
    for (const list of [d.on, d.scopes]) {
      expect(Array.isArray(list)).toBe(true)
      expect((list as unknown[]).every((s) => typeof s === 'string')).toBe(true)
    }
  })
  it('exactly one named export is a WorkflowEntrypoint subclass, and it is the documented class', () => {
    const classes = Object.entries(module)
      .filter(([name]) => name !== 'default')
      .filter(([, value]) => chainReaches(value))
      .map(([name]) => name)
    expect(classes).toEqual([className])
  })
})

describe('the example Worker entry', () => {
  it('exports the router as the handler and each automation class, and nothing else', () => {
    expect(Object.keys(worker).sort()).toEqual(['FollowUpStrategicDeal', 'ReplyToInbound', 'default'])
    expect(typeof worker.default.fetch).toBe('function')
    expect(worker.ReplyToInbound).toBe(replyToInbound.ReplyToInbound)
    expect(worker.FollowUpStrategicDeal).toBe(dealStage.FollowUpStrategicDeal)
  })
  it('wrangler.jsonc binds WORKFLOW_<NAME> to each class', () => {
    const wrangler = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')
    expect(wrangler).toMatch(/"binding":\s*"WORKFLOW_REPLY_TO_INBOUND"[^}]*"class_name":\s*"ReplyToInbound"/)
    expect(wrangler).toMatch(/"binding":\s*"WORKFLOW_DEAL_STAGE"[^}]*"class_name":\s*"FollowUpStrategicDeal"/)
    expect(wrangler).toMatch(/"main":\s*"src\/worker\.ts"/)
  })
})

describe('the removed webhook example is gone from the repository', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const OLD = ['webhook-receiver-example', 'runReply', 'REPLY_WORKFLOW', 'ReplyWorkflow']
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      if (
        ['node_modules', '.git', 'dist', '.claude', '.agents', 'knowledge', '.wrangler', '.turbo', 'coverage'].includes(
          name,
        )
      )
        return []
      const full = join(dir, name)
      return statSync(full).isDirectory() ? walk(full) : [full]
    })
  it('no file of the repo names the old package or its entry points, and none imports a removed module', () => {
    const self = fileURLToPath(import.meta.url)
    const hits: string[] = []
    for (const f of walk(root)) {
      if (f === self || f.endsWith('pnpm-lock.yaml') || !/\.(ts|tsx|mjs|js|json|jsonc|md|yml|yaml)$/.test(f)) continue
      const text = readFileSync(f, 'utf8')
      for (const word of OLD) if (text.includes(word)) hits.push(`${f.slice(root.length)}: ${word}`)
    }
    expect(hits).toEqual([])
  })
})
