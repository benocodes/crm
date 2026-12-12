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
declare const localEvents: EventTable<LocalEvents>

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

// `when` is typed by the events `on` names.
export const typedWhen = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  when: (event) => event.after.stage_id !== event.before?.stage_id,
})
export const wrongWhen = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  // @ts-expect-error a contact field is not on a deal event
  when: (event) => event.after.do_not_contact,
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
const env = { VIBASE_URL: 'u', VIBASE_API_KEY: 'k', WEBHOOK_SECRET: 's', AUTOMATION: {} as never }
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

// `this.env` in a subclass has the four names, and the author's extra bindings widen it.
export class Plain extends Automation<typeof builtIn> {
  async run(_event: AutomationEvent<typeof builtIn>, _step: WorkflowStep) {
    const names: [string, string, string, unknown] = [
      this.env.VIBASE_URL,
      this.env.VIBASE_API_KEY,
      this.env.WEBHOOK_SECRET,
      this.env.AUTOMATION,
    ]
    // @ts-expect-error not a binding the helper knows
    this.env.OPENAI_API_KEY
    return names
  }
}
export class Widened extends Automation<typeof builtIn, { OPENAI_API_KEY: string }> {
  async run(_event: AutomationEvent<typeof builtIn>, _step: WorkflowStep) {
    const key: string = this.env.OPENAI_API_KEY
    const url: string = this.env.VIBASE_URL
    return [key, url]
  }
}
