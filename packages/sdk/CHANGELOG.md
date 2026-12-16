# @vibase/sdk

## 0.9.0

### Minor Changes

- e975aed: An instance can hold one reserved deploy agent. Migration `0011_agent_reserved` adds the nullable `agents.reserved` (`'deploy'` marks the deploy agent, unique among agents); it is on the agent record (read-only: `agents.create` refuses it, `agents.update` has no such field), in `agent.created` and `agent.updated`, and `agents.update` of the reserved agent is `409 agent_reserved` for every caller. Its API-key principal holds exactly `agents:read`, `agents:write`, `webhooks:read` and `webhooks:write` from a constant in code, whatever its stored scopes say (no other agent can hold or be granted `agents:*`), and reaches only automation agents (those with an `automation_name`), their keys and their subscriptions: elsewhere it gets not found on reads and the unknown-agent refusal on writes, and `agents.create` without `automation_name` is `403 out_of_reach`. Nothing creates the agent yet.
- aef5c65: A webhook subscription can be addressed `automation:<name>`: the sender delivers it through the instance Worker's `AUTOMATIONS` service binding (a signed `POST https://automations.vibase.invalid/<name>` with the HTTP path's headers, 10 s timeout and outcome rules) instead of a public URL. The address is accepted on `webhooks.create`, and on `webhooks.update` when it sets `url`, only for the agent whose `automation_name` equals `<name>` (otherwise `400 invalid_url`), and is checked again at send time. Two new `last_error` codes: `no_binding` (the Worker has no `AUTOMATIONS` binding) and `automation_mismatch` (the agent no longer carries that name). Nothing binds the Worker yet, so existing subscriptions are unchanged.

## 0.8.0

### Minor Changes

- f55d72b: An automation declares which events start it with `where` and `becomes`, in place of `when`. `defineAutomation({ on: ['deal.stage_changed'], becomes: { stage_id: { in: wonStageIds } }, where: { amount_minor: { gte: 10_000_000 } } })` takes the SDK's typed filters, keyed by the filters of the list operation of each resource in `on`: a field that is not a filter of every type in `on`, an operator its kind lacks or an operand of the wrong type is a type error, a workspace's own `__c` fields included. `when` is gone from the declaration and the receiver, which no longer checks anything beyond `on`: `vibase-server automations deploy` writes `where` and `becomes` to the automation's subscription, so Vibase sends only the events that meet them, and a subscription that differs from the file counts as a change in the plan. A deploy against a server from before webhook conditions fails at the subscription step with the server's message; run it again after `vibase-server upgrade`. The generated SDK files carry the link from each event type to its list operation (`x-vibase-list` in the `api` document, `list` in the event table, `BuiltInEventsLists`), so run `vibase gen types` again for a workspace's own types. `@vibase/sdk` also exports `serialiseFilter` and `builtInOperations`.
- 0a4f268: A webhook subscription can filter events with `where` and `becomes`. Both are optional objects in the list filter grammar (`{"direction": "inbound"}`, `{"stage_id": "in.(<won stage ids>)"}`) on `webhooks.create` and `webhooks.update`, answered on the webhook record (`null` when none). `where` delivers only events whose record matches; `becomes` only a change into matching (a create counts). Conditions are checked when written (each field must be a filter of every subscribed type, readable by the owning agent) and evaluated at dispatch on the event as the agent may read it: an event that does not match gets no delivery and the cursor passes it. Control migration `0002_webhook_conditions` adds the nullable `webhook_subscriptions.conditions` column; existing subscriptions read as no conditions, so run `vibase-server upgrade` to apply it.

## 0.7.1

No changes in this release.

## 0.7.0

### Minor Changes

- 0404d33: An agent can carry an automation name. Migration `0010_agent_automation_name` adds the nullable, unique `agents.automation_name` (the base name of the automation file whose deploy made the agent); it is on the agent record, writable with `agents.create` and `agents.update` (`null` clears it, `409 automation_name_exists` when another agent holds the name), filterable, and carried by `agent.created` and `agent.updated`. `vibase-server automations deploy` and `remove` now find an automation's agent, key and subscription by that name: a deploy keeps one live key and one subscription and repairs the rest, it lists every agent whose name has no file as an orphan, and `deploy --prune` removes the orphans after everything else.
- e38ae67: Google Calendar capture (part 1): migration `0008_calendar_capture.sql` adds three settings to connections, all off. A connection's owner sets `capture_private_events`, `capture_internal_events` and `capture_events_without_contact` with `connections.update`, and the connection record gains `calendar_last_synced_at` and `calendar_last_error_code`. The SDK types now carry the three calendar settings and the two calendar sync fields. Upgrade instances to apply the migration.
- f3c2fc6: Calendar events (part 2): agents read meetings with `calendar_events.list` and `calendar_events.get` (REST `/api/v1/calendar-events`, MCP, CLI, SDK) under the new scope `calendar_events:read`; filter by `contact_id` and `booked_at` to ask whether someone has booked since a time. Meetings can be linked to deals, companies and notes. A mailbox purge and a person's erasure now handle meetings: purge records count `calendar_events_removed` and `calendar_events_detached`, and the erasure preview counts `calendar_events`. A source's `external_id` may be 1,024 characters.
- f9fe820: Google Calendar capture is on. Connecting or reconnecting a Google account now also asks for read-only calendar access, and each account that grants it has its primary calendar read about every minute. Connected accounts gain three Calendar settings, all off, and a Reconnect button for accounts without the permission. A mailbox purge also removes the calendar sync's own record. To turn it on: enable the Google Calendar API in your Google Cloud project, add the `calendar.events.readonly` scope to the OAuth consent screen, then reconnect accounts that are already connected.
- 1a09c0f: The instance now publishes its event catalog in `/api/v1/openapi.json`, in the OpenAPI 3.1 `webhooks` section: one entry per event type a webhook subscription can receive, with the shape of `before` and `after` per resource type (custom objects and `__c` fields included). The SDK's generated types carry the same section. `webhooks.create` and `webhooks.update` now answer `400 unknown_event_type` for an action no resource emits (`deal.stage_change`); existing subscriptions are left as they are.
- cf3c80b: The generated operation map carries each operation's `scope` (and `also_scope`), read from the document's `x-vibase-scope`; `OperationShape` gains both as optional, so a map generated earlier still compiles. `All` and `Propose` are exported as types. The runtime operation table is unchanged.
- ac56133: Typed events. `@vibase/sdk` exports `BuiltInEvents` (each event type to the event a webhook delivers), `builtInEvents` (each type's `resource_type` and `action`) and the helper types `EventTypeOf`, `EventOf`, `AnyEventOf` and `EventTable`. `vibase gen types` now also writes `WorkspaceEvents` and `workspaceEvents`, custom objects and `__c` fields included. Against an instance that does not publish its event catalog yet, both are empty.

## 0.6.1

No changes in this release.

## 0.6.0

### Minor Changes

- 02dd625: A mailbox purge or an erasure that keeps failing now says so on its record: `connection_purges` and `erasures` gain a read-only `failure` (`{ code, at, attempts, retry_at }`, or `null`) on list and get over REST, MCP, the CLI and the SDK. The Connected accounts and Erasures pages show "The last attempt failed. Vibase retries automatically." under a job with a failure. `status` is unchanged and the field is in no event.

## 0.5.0

### Minor Changes

- 43a2895: Adds `erasures.preview` (`POST /meta/v1/erasures/preview`, MCP tool `erasures_preview`): what erasing one person's data would do, by fixed rules. It shows who they are, their team and the other people in their conversations, and `counts`: how many records of each type would be erased, how many kept records they took part in or were linked to (each counted once), and the rows naming them that are cleared from what is kept. It also shows what blocks the erasure and the jobs that would run first. Nothing is listed item by item, and nothing can be chosen. It writes nothing.
  
  Only a workspace owner in a signed-in session may call it: agents get `403 user_required`, the `vibase` CLI and every connector `403 session_required`, other members `403 owner_required`. It cannot be proposed, and is unavailable on an instance with `--auth none`.
- 9659e52: Adds `erasures.list` and `erasures.get` (`GET /meta/v1/erasures`, `vibase erasures list`): the records of erasures, ids only, under `contacts:read`. `schema.get` lists the `erasures` table, and the event feed and webhooks show `erasure.*` events to readers of contacts. Nothing creates an erasure yet.
- 2d79207: `erasures.create` (`POST /meta/v1/erasures`): a workspace owner in a signed-in session erases one person. It is irreversible. The person's contacts and addresses leave every list and search at once, and the erasure runs to the end in the background (read `erasures.get`). Send exactly the contact, one of the person's addresses to confirm and the preview's `counts` as `expected_counts`. Nothing is kept or added item by item: the rules decide, and a body with any other field is refused. If anything has changed since the preview, the request is refused with the new preview.
- 93ad2d3: Disconnecting a mailbox (`connections.delete`) is now final for capture: a page that was in flight writes nothing and the sync run ends `inactive`.
  `connections.list` takes `state` (`connected`, the default, or `disconnected`, newest disconnected first), and a connection record has `disconnected_at`.
  A cursor belongs to the state it came from (`400 invalid_cursor` under the other). No migration.
- fbe5ae3: `messages.send` takes a `category`, `outreach` (the default) or `service`, on REST, MCP, the CLI and the SDK types. A send that is not `service` to an address whose email identity belongs to a contact with `do_not_contact` is now refused with `409 recipient_do_not_contact`, naming the addresses: at submission for a direct send, and at approval for a proposal, which stays pending. A reviewer may approve it with `edited_arguments` setting `category: service`.
  
  A send already queued when the flag is set is still delivered. An `idempotency_key` used before this release still replays. No database migration beyond `0003_do_not_contact`.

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
