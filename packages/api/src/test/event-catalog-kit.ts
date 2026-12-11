// Test-only. [[DX990]]: the workspace the event-catalog suites compose, from a schema file as a deployment's is: one custom object under `define`, `__c` fields on contacts and deals under `extend`.
import { parseSchemaFile } from '../custom/schema-file.js'
import { defineCustomObject } from '../custom/resource.js'
import { createVibaseRegistry } from '../operations.js'

export const SCHEMA_FILE = parseSchemaFile(
  JSON.stringify({
    version: 1,
    define: {
      projects__c: {
        label: 'Projects',
        fields: {
          name: { kind: 'text', required: true },
          budget: { kind: 'integer' },
          active: { kind: 'boolean', default: true },
          stage: { kind: 'enum', values: ['planned', 'done'], default: 'planned' },
        },
      },
    },
    extend: {
      contacts: {
        fields: { tier__c: { kind: 'enum', values: ['gold', 'silver'] }, seats__c: { kind: 'integer' } },
      },
      deals: { fields: { tier__c: { kind: 'enum', values: ['gold', 'silver'] } } },
    },
  }),
)

export const workspaceDefinitions = () =>
  Object.entries(SCHEMA_FILE.objects).map(([key, declaration]) => defineCustomObject(key, declaration))

export const workspaceRegistry = () =>
  createVibaseRegistry({ definitions: workspaceDefinitions(), extend: SCHEMA_FILE.extend })

const CRUD = ['created', 'deleted', 'updated']
/** [[DX990]] D2: every event type a subscription can receive on the workspace above, by resource type. */
export const EXPECTED_CATALOG: Record<string, string[]> = {
  agent: ['created', 'updated'],
  association: CRUD,
  blocked_sender: ['created', 'deleted'],
  calendar_event: ['created', 'updated'],
  company: CRUD,
  connection: CRUD,
  connection_purge: ['created', 'updated'],
  contact: ['created', 'deleted', 'merged', 'updated'],
  deal: ['created', 'deleted', 'stage_changed', 'updated'],
  erasure: ['created', 'updated'],
  file: ['created'],
  form: CRUD,
  identity: CRUD,
  interaction: CRUD,
  membership: CRUD,
  message: ['created'],
  note: CRUD,
  organization: ['created', 'updated'],
  pipeline: CRUD,
  pipeline_stage: CRUD,
  projects__c: CRUD,
  tag: CRUD,
  task: CRUD,
  thread: ['created'],
}
export const EXPECTED_TYPES = Object.entries(EXPECTED_CATALOG)
  .flatMap(([resource, actions]) => actions.map((a) => `${resource}.${a}`))
  .sort()
