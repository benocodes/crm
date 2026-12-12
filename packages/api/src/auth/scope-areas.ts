// A leaf with no imports, so a browser bundle can embed the catalogue at build time without pulling `@vibase/api`'s index ([[UI449]] D2; `@vibase/api/scope-areas`,
// beside `scope-descriptions`). `roles.ts` re-exports `NOT_DEFAULT_GRANT`. A catalogue test holds every declared scope's resource in exactly one area.

/** Scopes grantable to an agent but never part of a default grant ([[CORE261]] P2). */
export const NOT_DEFAULT_GRANT: readonly string[] = ['audit:read']

export type ScopeArea = {
  key: string
  name: string
  /** One sentence for the consent page; text only. */
  sentence: string
  /** The resources whose scopes belong to this area. */
  resources: readonly string[]
}

/** The consent areas ([[UI449]] D1), keyed by resource so every action of one resource sits in one area. */
export const SCOPE_AREAS: readonly ScopeArea[] = [
  {
    key: 'crm',
    name: 'CRM records',
    sentence: 'Your contacts, companies, deals, pipelines, tasks, notes and tags, and the links between them.',
    resources: ['contacts', 'companies', 'deals', 'pipelines', 'tasks', 'notes', 'tags', 'associations'],
  },
  {
    key: 'messages',
    name: 'Messages',
    sentence: 'Your emails, calendar events and chats, their attachments, and the mailboxes and forms behind them.',
    resources: ['interactions', 'calendar_events', 'messages', 'files', 'connections', 'blocked_senders', 'forms'],
  },
  {
    key: 'activity',
    name: 'Activity and approvals',
    sentence: 'The log of what happened in the workspace and the queue of changes waiting for review.',
    resources: ['events', 'action_requests'],
  },
  {
    key: 'integrations',
    name: 'Integrations',
    sentence: 'Webhooks that notify other systems, and the description of the workspace’s data.',
    resources: ['webhooks', 'schema'],
  },
  {
    key: 'admin',
    name: 'Administration',
    sentence:
      'Who is in the workspace, which agents act for it, invitations, the apps that sign people in, and the audit log.',
    resources: ['members', 'agents', 'invitations', 'oauth_clients', 'audit'],
  },
  // [[CORE543]] P6: every custom object's scopes (`<key>__c:read|write|request_approval`) sit here by the name rule in `areaOfScope`; the resources are the deployment's, so the list is empty.
  {
    key: 'custom',
    name: 'Custom records',
    sentence: 'The records of the custom objects this workspace defines.',
    resources: [],
  },
]

/** A custom object's resource name ends in this ([[CORE315]] D9); the leaf repeats the suffix rather than import it. */
const CUSTOM_SUFFIX = '__c'
const CUSTOM_AREA = 'custom'

/** [[UI913]]: the consent page's name for each area resource, shown on its own row of switches under the area's "Customize". The catalogue test holds one per area resource. */
export const RESOURCE_LABELS: Readonly<Record<string, string>> = {
  contacts: 'Contacts',
  companies: 'Companies',
  deals: 'Deals',
  pipelines: 'Pipelines',
  tasks: 'Tasks',
  notes: 'Notes',
  tags: 'Tags',
  associations: 'Links between records',
  interactions: 'Interactions: emails, meetings, calls and logged contact',
  calendar_events: 'Meetings',
  messages: 'Message content and sending',
  files: 'Attachments and files',
  connections: 'Connected mailboxes',
  blocked_senders: 'Blocked senders',
  forms: 'Forms',
  events: 'Event log',
  action_requests: 'Approval queue',
  webhooks: 'Webhooks',
  schema: 'Schema',
  members: 'Members',
  agents: 'Agents',
  invitations: 'Invitations',
  oauth_clients: 'Sign-in apps',
  audit: 'Audit log',
}

/** A resource's label: the catalogue's, else (a custom object, an unknown resource) its name without the `__c` suffix, underscores as spaces, first letter capital. */
export function resourceLabel(resource: string): string {
  if (Object.hasOwn(RESOURCE_LABELS, resource)) return RESOURCE_LABELS[resource]!
  const base = resource.endsWith(CUSTOM_SUFFIX) ? resource.slice(0, -CUSTOM_SUFFIX.length) : resource
  const words = base.replace(/_+/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** The key of the area a scope belongs to, by its resource; `null` for a name in no area or one that is not `resource:action`. */
export function areaOfScope(scope: string): string | null {
  const resource = /^([a-z][a-z0-9_]*):(?:read|read_metadata|request_approval|write)$/.exec(scope)?.[1]
  if (resource === undefined) return null
  if (resource.endsWith(CUSTOM_SUFFIX)) return CUSTOM_AREA
  return SCOPE_AREAS.find((a) => a.resources.includes(resource))?.key ?? null
}
