// Type-level tests (DX990 D6, D7): run by `pnpm -C packages/sdk typecheck`, over the built-in event map. Each negative has
// a positive sibling.
import {
  type AnyEventOf,
  builtInEvents,
  type BuiltInEvents,
  type EventOf,
  type EventTable,
  type EventTypeOf,
} from './index.js'

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

export function stageChanged(event: EventOf<BuiltInEvents, 'deal.stage_changed'>) {
  // `after` reads without `?.`
  const stage: string = event.after.stage_id
  // `before` is nullable, so it takes `?.`
  const prior: string | undefined = event.before?.stage_id
  // @ts-expect-error `before` may be null
  event.before.stage_id
  // and it is null that may be there, not a missing key
  const nullable: null extends typeof event.before ? true : false = true
  const required: undefined extends typeof event.before ? false : true = true
  const type: 'deal.stage_changed' = event.type
  // @ts-expect-error a deal's derived status is not in an event
  event.after.status
  return [stage, prior, nullable, required, type]
}

export function createdAndDeleted(
  created: EventOf<BuiltInEvents, 'deal.created'>,
  deleted: EventOf<BuiltInEvents, 'deal.deleted'>,
) {
  const noBefore: Equals<typeof created.before, null> = true
  const name: string = created.after.name
  // @ts-expect-error a created event has no `before`
  created.before?.name
  const noAfter: Equals<typeof deleted.after, null> = true
  const was: string | undefined = deleted.before?.name
  // @ts-expect-error a deleted event has no `after`
  deleted.after?.name
  return [noBefore, name, noAfter, was]
}

// @ts-expect-error not an event type (stage_changed, misspelt)
export type Misspelt = EventOf<BuiltInEvents, 'deal.stage_change'>

export const merged: EventTypeOf<BuiltInEvents> = 'contact.merged'
// @ts-expect-error a made-up event type
export const madeUp: EventTypeOf<BuiltInEvents> = 'contact.exploded'

export function narrows(event: AnyEventOf<BuiltInEvents>) {
  if (event.type === 'deal.stage_changed') {
    const stage: string = event.after.stage_id
    // @ts-expect-error a contact field is not on a deal
    event.after.do_not_contact
    return stage
  }
  if (event.type === 'contact.updated') {
    const flag: boolean = event.after.do_not_contact
    return flag
  }
  return null
}

export function channel(event: EventOf<BuiltInEvents, 'interaction.created'>) {
  const form: boolean = event.after.channel === 'form'
  // @ts-expect-error a value outside the channel enum
  const pigeon = event.after.channel === 'carrier_pigeon'
  return [form, pigeon]
}

export function tables() {
  const { 'deal.created': dealCreated, ...rest } = builtInEvents
  const whole: EventTable<BuiltInEvents> = { ...rest, 'deal.created': dealCreated }
  // @ts-expect-error a key is missing
  const missing: EventTable<BuiltInEvents> = rest
  const wrong: EventTable<BuiltInEvents> = {
    ...rest,
    // @ts-expect-error a row must match its key
    'deal.created': { resource_type: 'deal', action: 'updated' },
  }
  return [whole, missing, wrong]
}

// the map is inferred from the table's value, as `createClient` infers the operation map from its table (D6)
declare function mapOf<M>(table: EventTable<M>): M
export function inferred() {
  const map = mapOf(builtInEvents)
  const same: Equals<keyof typeof map, keyof BuiltInEvents> = true
  const stage: string = map['deal.stage_changed'].after.stage_id
  // @ts-expect-error the inferred map is not `any`
  map['deal.stage_changed'].after.status
  return [same, stage]
}
