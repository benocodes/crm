// Type-level tests (DX991 D2, D4, D6, D7), run by `pnpm -C packages/automation typecheck`. Each negative has a positive sibling.
import type { EventTable } from '@vibase/sdk'
import { Automation, type AutomationEvent, defineAutomation, type WorkflowStep } from './index.js'

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

// A workspace event map, as `vibase gen types` writes one: a custom object the built-ins do not have.
type LocalEvents = {
  'project__c.created': { type: 'project__c.created'; before: null; after: { name: string; budget: number | null } }
  'project__c.updated': {
    type: 'project__c.updated'
    before: { name: string; budget: number | null } | null
    after: { name: string; budget: number | null }
  }
}
// DX1035 D10: the link from each event type to its resource's list operation, and that list's filters, as `vibase gen types` writes them.
type LocalLists = { 'project__c.created': 'projects.list'; 'project__c.updated': 'projects.list' }
declare const localEvents: EventTable<LocalEvents, LocalLists>

// `on` takes the built-in types by default, refuses one that is not in the map, and takes a workspace type when `events` is passed.
export const builtIn = defineAutomation({
  on: ['contact.created', 'deal.stage_changed'],
  scopes: ['events:read', 'contacts:read'],
})
export const refused = defineAutomation({
  // @ts-expect-error not an event type
  on: ['contact.exploded'],
  scopes: ['events:read'],
})
export const workspaceType = defineAutomation({
  on: ['project__c.created'],
  scopes: ['events:read'],
  events: localEvents,
})
export const builtInRefusedByWorkspace = defineAutomation({
  // @ts-expect-error a built-in type is not in the workspace map
  on: ['contact.created'],
  scopes: ['events:read'],
  events: localEvents,
})
export const builtInTypeWithoutEvents = defineAutomation({
  // @ts-expect-error a workspace type is not in the built-in map
  on: ['project__c.created'],
  scopes: ['events:read'],
})

// `scopes` keeps its literals.
export const scopes: Equals<typeof builtIn.scopes, readonly ['events:read', 'contacts:read']> = true
export const onLiterals: Equals<typeof builtIn.on, readonly ['contact.created', 'deal.stage_changed']> = true

// DX1035 D9, D10: `where` and `becomes` are typed by the column filters of the list of each type in `on`. Each negative has a positive sibling.
export const specExample = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  becomes: { stage_id: { in: ['a', 'b'] } },
  where: { amount_minor: { gte: 10_000_000 } },
})
export const operators = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  where: {
    name: { not: { like: 'Test*' }, ilike: 'acme*' },
    owner_id: { is: null },
    currency: 'EUR',
    stage_id: { not: { in: ['x'] } },
  },
})
export const refusedField = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  // @ts-expect-error not a column filter of deals.list
  where: { nope: 1 },
})
export const refusedBecomesField = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  // @ts-expect-error a contact field is not a filter of deals.list
  becomes: { do_not_contact: true },
})
export const oneOfTwo = defineAutomation({
  on: ['deal.created', 'task.created'],
  scopes: ['events:read'],
  where: { created_by: 'someone' },
})
export const refusedOneOfTwo = defineAutomation({
  on: ['deal.created', 'task.created'],
  scopes: ['events:read'],
  // @ts-expect-error amount_minor filters deals.list and not tasks.list
  where: { amount_minor: { gte: 1 } },
})
export const refusedOperator = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  // @ts-expect-error a uuid has no gte
  where: { stage_id: { gte: 'a' } },
})
export const refusedNotOperator = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  // @ts-expect-error not carries the field's operators too: a uuid has no like
  where: { stage_id: { not: { like: 'a*' } } },
})
export const refusedOperand = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  // @ts-expect-error amount_minor takes a number
  where: { amount_minor: 'big' },
})
export const refusedIs = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  // @ts-expect-error is takes null on a non-boolean field
  where: { owner_id: { is: true } },
})
export const refusedWhen = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  // @ts-expect-error `when` is gone: the conditions are `where` and `becomes`
  when: (event: { type: string }) => event.type === 'deal.stage_changed',
})
export const noList = defineAutomation({
  on: ['association.created'],
  scopes: ['events:read'],
})
export const refusedWithoutList = defineAutomation({
  on: ['association.created'],
  scopes: ['events:read'],
  // @ts-expect-error association.created has no list: no field is a filter of it
  where: { name: 'x' },
})
export const emptyWhere = defineAutomation({ on: ['association.created'], scopes: ['events:read'], where: {} })

// A workspace map: a `__c` field and a custom object's own filters, from the workspace's tables.
export const workspaceWhere = defineAutomation({
  on: ['project__c.created', 'project__c.updated'],
  scopes: ['events:read'],
  events: localEvents,
  operations: localOperations,
  where: { budget: { gte: 1000 }, name: { in: ['a', 'b'] } },
  becomes: { budget: { is: null } },
})
export const refusedWorkspaceField = defineAutomation({
  on: ['project__c.created'],
  scopes: ['events:read'],
  events: localEvents,
  operations: localOperations,
  // @ts-expect-error the built-in deals filters are not the workspace object's
  where: { amount_minor: 1 },
})
export const refusedWorkspaceOperand = defineAutomation({
  on: ['project__c.created'],
  scopes: ['events:read'],
  events: localEvents,
  operations: localOperations,
  // @ts-expect-error budget is an integer
  where: { budget: 'a lot' },
})

// `AutomationEvent<D>`: the payload narrows on `payload.type` to that type's before/after, and refuses a type outside `on`.
const two = defineAutomation({ on: ['deal.stage_changed', 'contact.created'], scopes: ['events:read'] })
export function narrows(event: AutomationEvent<typeof two>) {
  const payload = event.payload
  if (payload.type === 'deal.stage_changed') {
    const stage: string = payload.after.stage_id
    // @ts-expect-error a contact field is not on a deal
    payload.after.do_not_contact
    return stage
  }
  const name: string | null = payload.after.name
  // @ts-expect-error a contact created event has no before
  payload.before?.name
  // @ts-expect-error contact.updated is not in on
  const outside: 'contact.updated' = payload.type
  return [name, outside]
}
export function workspacePayload(event: AutomationEvent<typeof workspaceType>) {
  const budget: number | null = event.payload.after.budget
  // @ts-expect-error a field the object does not declare
  event.payload.after.deadline
  return budget
}
const idEvent = defineAutomation({ on: ['contact.created'], scopes: ['events:read'] })
export const eventId: string = ({} as AutomationEvent<typeof idEvent>).instanceId

// `automation.client(env)` is typed by the declaration's operations.
const env = { VIBASE_URL: 'u' }
export function clientIsTyped() {
  const contact: Promise<{ id: string }> = builtIn.client(env).contacts.get({ id: 'x' })
  // @ts-expect-error no such namespace in the built-in table
  builtIn.client(env).projects
  // @ts-expect-error id is required by contacts.get
  builtIn.client(env).contacts.get({})
  return contact
}
declare const localOperations: Parameters<typeof defineAutomation<LocalEvents, LocalOps>>[0]['operations']
type LocalOps = {
  'projects.list': {
    namespace: 'projects'
    method: 'list'
    args: { name?: string }
    result: { data: { name: string }[] }
    proposable: false
    paginated: false
    filters: { name: ['text', 'eq' | 'in' | 'like']; budget: ['integer', 'eq' | 'gte' | 'is'] }
  }
  'projects.get': {
    namespace: 'projects'
    method: 'get'
    args: { id: string }
    result: { name: string }
    proposable: false
    paginated: false
  }
}
export const withOperations = defineAutomation({
  on: ['project__c.created'],
  scopes: ['events:read'],
  events: localEvents,
  operations: localOperations,
})
export async function operationsTyped() {
  const project: { name: string } = await withOperations.client(env).projects.get({ id: 'p' })
  // @ts-expect-error the custom table has no contacts namespace
  withOperations.client(env).contacts
  return project
}

// DX1051 D4: `client` takes VIBASE_URL only; the shared key field and the signing secret are refused at the call.
export function clientEnvIsClosed() {
  // @ts-expect-error the one shared key field is gone
  builtIn.client({ VIBASE_URL: 'u', VIBASE_API_KEY: 'k' })
  // @ts-expect-error the signing secret is gone
  builtIn.client({ VIBASE_URL: 'u', WEBHOOK_SECRET: 's' })
  // @ts-expect-error a declaration has no fetch: the router is the Worker's handler
  builtIn.fetch
}

// `this.env` in a subclass has VIBASE_URL, and the author's extra bindings widen it.
export class Plain extends Automation<typeof builtIn> {
  async run(_event: AutomationEvent<typeof builtIn>, _step: WorkflowStep) {
    const url: string = this.env.VIBASE_URL
    // @ts-expect-error not a binding the helper knows
    this.env.OPENAI_API_KEY
    // @ts-expect-error DX1051: the webhook secret is gone, a router checks no signature
    this.env.WEBHOOK_SECRET
    // @ts-expect-error DX1051: the key is read by name (VIBASE_API_KEY_<NAME>), never as one shared field
    this.env.VIBASE_API_KEY
    // @ts-expect-error DX1051: no Workflow binding on an automation's own env: the router holds them
    this.env.AUTOMATION
    return url
  }
}
export class Widened extends Automation<typeof builtIn, { OPENAI_API_KEY: string }> {
  async run(_event: AutomationEvent<typeof builtIn>, _step: WorkflowStep) {
    const key: string = this.env.OPENAI_API_KEY
    const url: string = this.env.VIBASE_URL
    return [key, url]
  }
}
