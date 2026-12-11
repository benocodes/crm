import { adminOperations } from './admin/operations.js'
import { Registry } from './registry.js'
import { agents } from './resources/agents.js'
import { calendarEvents } from './resources/calendar-events.js'
import { companies } from './resources/companies.js'
import { blockedSenders } from './resources/blocked-senders.js'
import { forms } from './resources/forms.js'
import { connections } from './resources/connections.js'
import { connectionPurges } from './resources/connection-purges.js'
import { erasures } from './resources/erasures.js'
import { files } from './resources/files.js'
import { interactions } from './resources/interactions.js'
import { messages } from './resources/messages.js'
import { threads } from './resources/threads.js'
import { contacts } from './resources/contacts.js'
import { identities } from './resources/identities.js'
import { memberships } from './resources/memberships.js'
import { deals } from './resources/deals.js'
import { notes } from './resources/notes.js'
import { pipelineStages } from './resources/pipeline-stages.js'
import { pipelines } from './resources/pipelines.js'
import { tags } from './resources/tags.js'
import { tasks } from './resources/tasks.js'
import { fixtures } from './test/fixtures.js'
import { runContractSuite } from './test/contract.js'
import { noOrganizationOnWire } from './test/no-organization-on-wire.js'
import { d1Backend } from './test/d1-backend.js'
import { PROJECTS_KEY, createCustomTables, projectsDefinition } from './test/custom-objects.js'

// The prepared resources through the same prepared path on a local D1 binding per tenant: the SAME assertions as the Postgres run
// in contract.integration.postgres.test.ts ([[CORE35]] D16, [[CORE36]] rule 9).
// The six messaging resources join in CORE72 (CORE69 D17), seeded by `kit.capture`.
// Administration joins the D1 run in CORE40 (P10). api_keys left it with the move of its operations to the control plane ([[CORE351]]): its suite is `admin/api-keys-control.integration.d1.test.ts`.
runContractSuite({
  registry: adminOperations().reduce(
    (r, op) => r.register(op),
    new Registry()
      .registerResource(tasks)
      .registerResource(notes)
      .registerResource(tags)
      .registerResource(connections)
      .registerResource(connectionPurges)
      .registerResource(erasures)
      .registerResource(blockedSenders)
      .registerResource(forms)
      .registerResource(pipelines)
      .registerResource(pipelineStages)
      .registerResource(deals)
      .registerResource(companies)
      .registerResource(contacts)
      .registerResource(identities)
      .registerResource(memberships)
      .registerResource(agents)
      .registerResource(threads)
      .registerResource(messages)
      .registerResource(interactions)
      .registerResource(files)
      .registerResource(calendarEvents)
      .registerResource(projectsDefinition()),
  ),
  fixtures: {
    tasks: fixtures.tasks!,
    notes: fixtures.notes!,
    tags: fixtures.tags!,
    connections: fixtures.connections!,
    connection_purges: fixtures.connection_purges!,
    erasures: fixtures.erasures!,
    blocked_senders: fixtures.blocked_senders!,
    forms: fixtures.forms!,
    pipelines: fixtures.pipelines!,
    pipeline_stages: fixtures.pipeline_stages!,
    deals: fixtures.deals!,
    companies: fixtures.companies!,
    contacts: fixtures.contacts!,
    identities: fixtures.identities!,
    memberships: fixtures.memberships!,
    agents: fixtures.agents!,
    threads: fixtures.threads!,
    messages: fixtures.messages!,
    interactions: fixtures.interactions!,
    files: fixtures.files!,
    calendar_events: fixtures.calendar_events!,
    // [[CORE315]]: a test-declared custom object, served by the generic layer; D1 only (its table is created per tenant by `setup`, nothing applies it in production yet).
    [PROJECTS_KEY]: { input: async () => ({ name: 'Contract project' }), patch: async () => ({ stage: 'active' }) },
  },
  checks: [noOrganizationOnWire],
  backend: d1Backend({ setup: (d1) => createCustomTables(d1) }),
})
