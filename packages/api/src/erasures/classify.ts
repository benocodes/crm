// [[CORE876]]: the erasure classifier. Stub.
import type { D1Binding } from '@vibase/storage'
import type { AnyResource } from '../registry.js'
import type { BuiltInLookup } from '../resources/built-ins.js'

export interface ErasureDefinitions {
  builtIns: BuiltInLookup
  definitions: readonly AnyResource[]
}
export interface RecordRef {
  type: string
  id: string
}
export interface ErasureClassification {
  person: {
    contact_id: string
    name: string | null
    contacts: { id: string; name: string | null }[]
    identities: { id: string; kind: string; value: string }[]
  }
  team: { identity_id: string; kind: string; value: string }[]
  outside: {
    identity_id: string
    kind: string
    value: string
    contact_id: string | null
    contact_name: string | null
  }[]
  always: {
    contacts: string[]
    identities: string[]
    participants: string[]
    links: string[]
    blocked_senders: string[]
    custom_records: RecordRef[]
    action_requests: string[]
  }
  unless_kept: {
    threads: string[]
    interactions: string[]
    notes: string[]
    tasks: string[]
    custom_records: RecordRef[]
  }
  kept_counts: { threads: number; interactions: number; action_requests: number; action_executions: number }
}

export async function classifyErasure(
  _binding: D1Binding,
  contactId: string,
  _definitions: ErasureDefinitions,
): Promise<ErasureClassification> {
  return {
    person: { contact_id: contactId, name: null, contacts: [], identities: [] },
    team: [],
    outside: [],
    always: {
      contacts: [],
      identities: [],
      participants: [],
      links: [],
      blocked_senders: [],
      custom_records: [],
      action_requests: [],
    },
    unless_kept: { threads: [], interactions: [], notes: [], tasks: [], custom_records: [] },
    kept_counts: { threads: 0, interactions: 0, action_requests: 0, action_executions: 0 },
  }
}
