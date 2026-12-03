# @vibase/sdk

## 0.4.0

### Minor Changes

- 5525e89: A connection record has a new read-only `syncing` boolean (`connections.list` and `connections.get`, on REST, MCP, the CLI and the SDK): true while a sync of an active mailbox holds the sync lease, or a sync requested in the last 5 minutes is still waiting for one. A run that stopped without finishing can leave it true for up to 5 minutes. No schema change and no reinstall.
- d66995e: Public profile identities. `identities` now takes six more kinds: `linkedin`, `x`, `github`, `instagram`, `facebook` and `tiktok`. A profile may be given as a URL or a handle, and the lowercase handle is stored. Creating, the `?kind=&value=` filter and `identities.resolve` all accept either form, and `contacts.merge` moves profiles to the surviving contact. A value that is not a profile of that platform is `400 invalid_identity`. Capture and form mapping still match email and phone only.
  
  **Clients that switch on an identity's `kind` must handle six new values.** The `kind` type in the SDK is wider.
  
  The six kinds are rows of the `identity_kinds` table. After a profile identity exists, do not roll the Worker back to an earlier release: it cannot read one.
- 5601d47: A public profile identity can be marked as your organisation's own (`own: true`), under the same rules as `email` and `phone`: pass exactly one of `contact_id` or `own: true`, and only a signed-in person can mark an identity own or give an own identity to a contact (`403 user_required` for an agent). Capture and form mapping still match email and phone only.
- d59ad73: Deals have a main company, and contacts and companies have an owner. `deals.company_id` is the deal's customer (set on create or update, `null` clears it; further companies stay associations); `contacts.owner_id` and `companies.owner_id` name the user or agent responsible and grant no access. All three are filters of their lists. Deleting a company now unlinks its deals as it does its contacts (one `deal.updated` each).
  
  **Breaking: the deals filter that meant "linked to this company by an association" is now `linked_company_id` (CLI `--linked-company-id`).** `company_id` on `deals.list` and `deals.aggregate` now filters the new column.
  
  The genesis schema changed in place: existing installs must be reinstalled, not upgraded.
- 7408218: `organization_id` is gone from every CRM record, event and webhook payload: contacts, companies, deals, tasks, notes, tags, pipelines, forms, agents, connections, messages, custom objects and the rest no longer return it, `events.list` and `events.get` no longer carry it (nor the `before` and `after` snapshots), and the webhook body is the same event record. A database serves one organisation, so the field named nothing. `me.get` still names the organisation (`organization.id`, `memberships[].organization_id`). `schema.get` still lists the physical column, now with `exposed: false`. Events already stored are not rewritten. The generated SDK types drop the field from the record types.
- 1895975: The control database's tables no longer carry an `organization_id` column (invitations, webhook subscriptions, secrets, dispatch state and deliveries, API keys, connector settings, connection credentials): only `control_deployment`, the marker, has one. The three webhook keys onto `webhook_subscriptions` are plain, and the indexes lose their leading column. API keys and webhook subscriptions no longer answer `organization_id` over REST, MCP or in the SDK's types. The control pairing check (the control marker equals the CRM marker) is now the one organisation guard on control rows: the rail tick, the Gmail cron, the Gmail sync Workflow step and `owner-reset` each pass it before their first control read. The control genesis changed in place: an earlier install is reinstalled, not upgraded.
- 0d89f40: A file is linked to a contact or a company through an association, like any other link: `contact_files` and `company_files` are gone, with their routes (`/api/v1/contact-files`, `/api/v1/company-files`), MCP tools, CLI commands, `contact_file.*` and `company_file.*` events and `contact_files:*` and `company_files:*` scopes. Create the link with `associations.create` (a `files` end and a `contacts` or `companies` end); deleting a contact or a company tombstones its file links, and merging contacts carries them. The database also has a `record_links` view that reads any link from either side. The CRM genesis changed: earlier installs are reinstalled, not upgraded.
- 89f5941: Forms apply no tags. `form_tags` leaves the genesis schema, `forms.create` and `forms.update` no longer take `tag_ids` (a body that sends it is refused with `400 validation_error`, like any unknown field), the form record and its `form.*` events no longer carry it, and a submission links no tag. To tag by form, act outside Vibase: on an `interaction.created` event with channel `form`, the interaction's `created_by` is the form's id, so a workflow or an agent holding `events:read`, `interactions:read`, `contacts:read`, `tags:read` and `associations:write` can read the event, take the `from` participant's identity, get its contact with `identities.get` and link a tag with `associations.create`. The genesis changed in place: reinstall earlier instances, do not upgrade them.
- d7369f6: An execution's outcome is stored once, on its `action_executions` row. An action request no longer stores `result`, `error_code`, `error_message` or `executed_at`: they are read from its execution, with the same values as before, and `execution_id` is now set for inline approvals too, because an approved operation that runs inline writes one `done` execution in the approval's own unit (with `action_execution.created` and `action_execution.completed` events, readable through `action_executions.get` and `.list`). The `action_requests` list no longer takes `error_code`, `error_message` or `executed_at` filters (filter executions, or the request's `status`), and an `action_request.*` event's `after` no longer carries the four outcome fields: the outcome is in the execution's own event. Existing installs are reinstalled, not upgraded (the CRM genesis changed in place).
- 98515d6: A sender's name lives on the participant. `messages.author` leaves the genesis schema and the message record, REST, MCP, CLI and SDK types, and the `message.created` event; each interaction participant is now `{ identity_id, role, name }`, with `name` the display name the channel gave for that address (null when it gave none), stored for every role by Gmail capture and by form submissions. The webhook receiver example reads its sender from the `from` participant's identity, so its agent also needs `identities:read`. The genesis changed in place: reinstall earlier instances, do not upgrade them.

## 0.3.2

No changes in this release.

## 0.3.1

### Patch Changes

- 87b0dc0: The npm package pages link to the docs site (https://docs.vibase.ai), the source repository and the issue tracker.

## 0.3.0

### Minor Changes

- dbdce3d: `@vibase/sdk` is built, layout-checked and packed with every release as `vibase-sdk-<version>.tgz`, and joins `@vibase/cli` and `@vibase/server-d1` in one fixed version group.
