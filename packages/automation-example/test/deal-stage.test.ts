import { readFileSync } from 'node:fs'
import { generateWorkspace } from '@vibase/sdk/generate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import automation, { FollowUpStrategicDeal } from '../src/deal-stage.js'
import router from '../src/worker.js'
import { API_KEY, eventRecord, IDS, proposals, setup } from './kit.js'
import { FakeWorkflow } from '../../automation/test/helpers.js'

afterEach(() => vi.unstubAllGlobals())

// DX997 group 3: the deal-stage automation is typed by `vibase gen types` output for a checked-in schema file (the types themselves are proven by `test/deal-stage.typecheck.ts`, in `pnpm typecheck`).
const file = (path: string) => readFileSync(new URL(`../workspace/${path}`, import.meta.url), 'utf8')

describe('the workspace fixture is what `vibase gen types` writes today', () => {
  it('regenerating from vibase.schema.json reproduces both committed files byte for byte', async () => {
    const generated = await generateWorkspace({
      source: { schema: file('vibase.schema.json'), name: 'vibase.schema.json' },
    })
    for (const [name, text] of [
      ['operations.ts', generated.operations],
      ['types.ts', generated.types],
    ] as const)
      if (file(`generated/${name}`) !== text)
        throw new Error(
          `packages/automation-example/workspace/generated/${name} is out of date. Regenerate it from the repo root: ` +
            'pnpm -C packages/sdk generate --schema packages/automation-example/workspace/vibase.schema.json --out packages/automation-example/workspace/generated',
        )
  }, 120_000)
  it('the schema file declares the deal field the automation reads', () => {
    const schema = JSON.parse(file('vibase.schema.json')) as { extend: { deals: { fields: Record<string, unknown> } } }
    expect(Object.keys(schema.extend.deals.fields)).toContain('renewal_tier__c')
  })
})

const stageChanged = (tier: string | null) =>
  eventRecord({
    type: 'deal.stage_changed',
    resource_type: 'deal',
    resource_id: IDS.interaction,
    before: { id: IDS.interaction, name: 'Acme renewal', stage_id: 's1' },
    after: {
      id: IDS.interaction,
      name: 'Acme renewal',
      stage_id: 's2',
      renewal_tier__c: tier,
      account_owner__c: 'Dana',
    },
  })

describe('the deal-stage automation', () => {
  it('proposes one follow-up task naming the deal and the move, through one step, with the event id as its dedup key', async () => {
    const event = stageChanged('strategic')
    const { vibase, shim, run } = setup(FollowUpStrategicDeal, event)
    await run()
    expect(shim.names).toEqual(['propose-follow-up'])
    expect(proposals(vibase)).toHaveLength(1)
    expect(proposals(vibase)[0]!.body).toMatchObject({
      operation: 'tasks.create',
      arguments: { title: 'Follow up on Acme renewal', description: expect.stringContaining('from stage s1 to s2') },
      dedup_key: event.id,
    })
    expect(vibase.authorizations()).toEqual(new Set([`Bearer ${API_KEY}`]))
  })
  it("declares where as the subscription holds it, in the wire form, and no becomes (a stage id is the owner's, so the example cannot name one)", () => {
    expect(automation.where).toEqual({ renewal_tier__c: ['eq.strategic'] })
    expect(automation.becomes).toBeUndefined()
    expect('when' in automation).toBe(false)
  })
  it('the router starts a run of this automation for every stage change it is delivered: the subscription filters, the router does not', async () => {
    for (const tier of ['strategic', 'standard', null] as const) {
      const workflow = new FakeWorkflow()
      const response = await router.fetch(
        new Request('http://worker.test/deal-stage', {
          method: 'POST',
          headers: { 'webhook-id': `evt-${tier}` },
          body: JSON.stringify(stageChanged(tier)),
        }),
        { WORKFLOW_DEAL_STAGE: workflow },
      )
      expect(response.status).toBe(200)
      expect(workflow.creates).toHaveLength(1)
    }
  })
})
