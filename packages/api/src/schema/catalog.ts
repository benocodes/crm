import { JOB_FAILURE_DESCRIPTION } from '../resources/job-failure.js'
import { catalogText } from '../declarations/builtin.js'
import { companiesDeclaration } from '../declarations/companies.js'
import { contactsDeclaration } from '../declarations/contacts.js'
import { dealsDeclaration } from '../declarations/deals.js'
import { tasksDeclaration } from '../declarations/tasks.js'
import { LEFT_TO_YOU, OUT_OF_REACH } from '../erasures/descriptions.js'
import {
  CAPABILITIES_DESCRIPTION,
  CALENDAR_LAST_ERROR_DESCRIPTION,
  CALENDAR_LAST_SYNCED_DESCRIPTION,
  CALENDAR_SETTING_DESCRIPTIONS,
  CONNECTOR_DESCRIPTION,
  DISCONNECTED_AT_DESCRIPTION,
  SYNCING_DESCRIPTION,
} from '../resources/connections.js'

// API63 D6, D16: the code-owned meaning of the built-in tables. Physical facts (types, nullability, keys) come from the database;
// this module adds what the database cannot declare. A migration that adds a table or column adds its text here, in the same
// change (for contacts, companies, deals and tasks, in the table's declaration under `declarations/` instead, [[CORE554]]): the completeness test (schema.storage.integration.test.ts) fails otherwise. At runtime the database still wins: a
// table or column missing here is listed without a description.

/** A column's text: a bare string is the description; an object also overrides the default label. */
export interface ColumnText {
  label?: string
  description: string
}
export interface TableText {
  label: string
  description: string
  columns: Record<string, string | ColumnText>
  /** Text of the table's derived record fields ([[CORE131]] D11), by field name. */
  derived?: Record<string, string | ColumnText>
}
export interface Catalog {
  tables: Record<string, TableText>
  /** Shared bookkeeping columns, used by every catalogued table that has the column and no text of its own. */
  common: Record<string, string>
}

/**
 * D9: tables that are engine or channel mechanism, never listed: the D1 tenancy marker, the runtime's assertion table, and
 * the channel provider-id maps ([[CORE25]] D17). `_cf_*`, `sqlite_*` and `d1_migrations` are excluded in SQL, by prefix.
 */
/** [[CORE243]] D5: the reserved prefix of the built-in auth provider's tables (Better Auth's own, written only by it). Hidden whatever the table's name ends in. */
export const AUTH_TABLE_PREFIX = 'auth_'
export const HIDDEN_TABLES: readonly string[] = [
  'deployment',
  'unit_assertion',
  'message_sources',
  'thread_sources',
  'connection_watches',
  // [[CHN1013]] D11: the lease, cursor and last error of every sync stream of a connection (mail, calendar, ...).
  'connection_sync_streams',
  'search_keys',
  // [[CHN858]]: the purge's staging and its pending R2 keys are machinery; the purge record itself is a resource ([[CHN860]]).
  'purge_staged',
  'connection_purge_objects',
  // [[CORE875]] P6: an erasure's pending R2 keys are machinery; the erasure record itself is a resource ([[CORE897]]).
  'erasure_objects',
]

/** D6: a column's default label is its name with `_` as spaces and the first letter capitalised (`due_at` -> "Due at"). */
export const defaultLabel = (name: string): string => {
  const spaced = name.replaceAll('_', ' ')
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

export const CATALOG: Catalog = {
  common: {
    id: 'Unique id (UUIDv7).',
    created_by: 'The principal (user or agent) that created the row.',
    created_at: 'When the row was created.',
    updated_at: 'When the row last changed.',
    deleted_at: 'When the row was deleted (soft delete); null while the row is live.',
  },
  tables: {
    organizations: {
      label: 'Organizations',
      description: 'The organisation this workspace database belongs to. A D1 deployment holds exactly one.',
      columns: {
        id: 'The organisation id; equals the deployment marker.',
        name: 'Display name of the organisation.',
        auth_provider: 'The sign-in provider that owns the organisation link (for example clerk); null until linked.',
        auth_org_id: "The provider's id for this organisation; null until linked.",
        created_at: 'When the organisation was created.',
        updated_at: 'When the organisation last changed.',
      },
    },
    principals: {
      label: 'Principals',
      description:
        'Everyone and everything that can act and be recorded as an actor: users, agents and the system. Read through the users and agents resources; no operation lists principals directly.',
      columns: {
        id: 'The principal id; users and agents reuse it as their own id.',
        kind: 'What kind of actor: user, agent or system.',
        created_at: 'When the principal was created.',
      },
    },
    events: {
      label: 'Events',
      description:
        'The outbox: one row per change to a record, written in the same unit as the change. Append-only, with one exception: when a mailbox is purged, the content of the events of its removed records is emptied, leaving their id, type and time. Hooks and the agent cursor read it; no operation lists it yet.',
      columns: {
        seq: 'The commit order: SQLite assigns it as each event is stored, so it always increases in the order changes became visible. The feed pages by it; it is never shown to callers (the event id is the cursor).',
        id: 'Event id (UUIDv7), the public identifier of the event. It increases with the time the event was minted, which is not always the order it was committed in; use seq for order.',
        created_at: 'When the event was recorded.',
        type: 'Event type, resource.action (for example task.created).',
        resource_type: 'The kind of record that changed (for example task).',
        resource_id: 'The id of the record that changed.',
        actor_id: 'The principal that made the change.',
        before: 'The record before the change as JSON; null for a creation.',
        after: 'The record after the change as JSON; null for a deletion.',
      },
    },
    tasks: catalogText(tasksDeclaration),
    companies: catalogText(companiesDeclaration),
    contacts: catalogText(contactsDeclaration),
    identities: {
      label: 'Identities',
      description:
        "An address (email, phone or a public profile) that resolves to a contact's, to the organisation itself when own, or to nobody yet when unattached (captured but not given a contact).",
      columns: {
        kind: 'email, phone, or a public profile handle: linkedin, x, github, instagram, facebook, tiktok.',
        value: 'The address: emails lowercase, phones E.164, profiles the lowercase handle, never a URL.',
        contact_id:
          'The contact the address belongs to; null for an own address of the organisation, or for an unattached address that has no contact yet.',
        own: "True for the organisation's own addresses and profiles (no contact); false for a contact's and for an unattached address.",
      },
    },
    identity_kinds: {
      label: 'Identity kinds',
      description:
        'The kinds of address an identity may hold: one row per kind the deployment accepts, referenced by identities.kind. Reference data added only by migrations; no operation reads or writes it.',
      columns: {
        kind: 'The kind name, for example email or linkedin.',
      },
    },
    channels: {
      label: 'Channels',
      description:
        'The channels a conversation can arrive through: one row per channel the deployment accepts, referenced by threads.channel, messages.channel and interactions.channel. Reference data added only by migrations; no operation reads or writes it.',
      columns: {
        channel: 'The channel name, for example email or linkedin.',
      },
    },
    message_kinds: {
      label: 'Message kinds',
      description:
        'The kinds of captured message: one row per kind the deployment accepts, referenced by messages.kind. Reference data added only by migrations; no operation reads or writes it.',
      columns: {
        kind: 'The kind name, for example message or reaction.',
      },
    },
    interaction_kinds: {
      label: 'Interaction kinds',
      description:
        'The kinds of interaction on a timeline: one row per kind the deployment accepts, referenced by interactions.kind. Reference data added only by migrations; no operation reads or writes it.',
      columns: {
        kind: 'The kind name, for example message or meeting.',
      },
    },
    connection_providers: {
      label: 'Connection providers',
      description:
        "The providers an account can be connected through: one row per provider the deployment accepts, referenced by connections.provider. Reference data: the migrations add google, and connections.create adds an installed connector's provider id the first time it connects one; no operation reads it.",
      columns: {
        provider: "The provider name: google, or the id of an installed connector's provider.",
      },
    },
    association_relations: {
      label: 'Association relations',
      description:
        'The kinds of link between two records: one row per relation the deployment accepts, referenced by associations.relation. Reference data added only by migrations; no operation reads or writes it.',
      columns: {
        relation: 'The relation name, for example related_to.',
      },
    },
    message_categories: {
      label: 'Message categories',
      description:
        'What a message being sent is: one row per category the deployment accepts, outreach or service. Reference data added only by migrations; no operation reads or writes it.',
      columns: {
        category: 'The category name, for example outreach.',
      },
    },
    users: {
      label: 'Users',
      description:
        'People who can sign in. Listed by the users operations (members:read); membership in the organisation is in memberships.',
      columns: {
        id: 'The user id; equals the principal id.',
        created_at: 'When the user was first seen.',
        updated_at: 'When the profile last changed.',
        email: 'Sign-in email, lowercase.',
        name: 'Display name from the sign-in provider.',
        auth_provider: 'The sign-in provider (for example clerk); null for a seeded user.',
        auth_subject: "The provider's id for the user; null for a seeded user.",
        email_verified: 'Whether the provider verified the email.',
      },
    },
    memberships: {
      label: 'Memberships',
      description:
        'Which users belong to the organisation, and with which role. Kept in step with the sign-in provider.',
      columns: {
        user_id: 'The member.',
        role: 'owner (every scope) or member (the member-flagged scopes).',
        deleted_at: 'When the membership ended; null while the user is a member.',
      },
    },
    agents: {
      label: 'Agents',
      description:
        'Software principals that read Vibase and propose actions, each with a fixed list of scopes and its own API keys.',
      columns: {
        id: 'The agent id; equals the principal id.',
        name: 'Display name of the agent.',
        scopes:
          "The scopes granted to the agent, as a JSON array of strings (for example tasks:read). The agents holding one scope: SELECT a.id FROM agents a, json_each(a.scopes) s WHERE s.value = 'deals:write'",
        disabled_at: 'When the agent was disabled; null while enabled.',
        auth_provider:
          'The sign-in provider that identifies the agent (for example clerk); null for an agent that only uses API keys.',
        auth_subject: "An agent account: the provider's id of the user whose role is agent; null otherwise.",
        auth_client_id: 'A delegated agent: the OAuth client the person consented to; null otherwise.',
        delegated_by: 'A delegated agent: the user who consented and whose role bounds its scopes; null otherwise.',
        automation_name:
          'The automation the agent belongs to: the base name of the automation file whose deploy made it; null for every other agent. Unique among the agents that have one.',
        reserved:
          "Set (to 'deploy') on the one agent Vibase itself owns, the deploy agent of an instance: it cannot be updated, and its scopes are fixed in code; null for every agent an owner made. Read-only.",
      },
    },
    threads: {
      label: 'Threads',
      description: 'A conversation: the messages that belong together, on one channel.',
      columns: {
        channel: 'Where the conversation happens: a row of channels. Capture writes email or form.',
        subject: 'The conversation subject, if the channel has one.',
      },
    },
    messages: {
      label: 'Messages',
      description:
        'One captured message (or reaction) in a thread. The body is not in the database: content_key points at stored content.',
      columns: {
        thread_id: 'The thread the message belongs to.',
        channel: 'The channel the message arrived on: a row of channels. Capture writes email or form.',
        kind: 'message or reaction.',
        external_id: "The channel's own id for the message (for email, the Message-ID header).",
        in_reply_to: 'The external id of the message this one replies to, if any.',
        occurred_at: 'When the message was sent or received.',
        preview: 'A short plain-text excerpt of the body.',
        content_key:
          'Secret: the object-store key of the stored body. Never returned; read content through the message content operations.',
        version: 'Increases when the stored content of the message is replaced.',
        retracted_at: 'When the message was retracted by its author or the channel; null otherwise.',
      },
    },
    interactions: {
      label: 'Interactions',
      description:
        'Something that happened between the organisation and others, on a timeline. Captured rows come from a connected channel and never change (today messages and reactions); logged rows are touches an agent or a person recorded.',
      columns: {
        kind: 'A row of interaction_kinds: message and reaction are captured; meeting, call, dm, follow, connection_request, connection_accepted and comment are for logged rows.',
        channel: 'Where it happened: a row of channels. Capture writes email or form; a logged row names any channel.',
        direction: "inbound or outbound, from the organisation's point of view.",
        occurred_at: 'When it happened.',
        thread_id: 'The thread of the underlying message; null for a logged row.',
        message_id: 'The underlying message; null for a logged row.',
        summary: 'A short text of what happened, at most 2000 characters; null when none was given.',
        external_ref:
          'The reference the recorder gave to avoid logging one touch twice, unique per channel among live rows; null when none was given.',
        origin: 'captured (from a connected channel) or logged (recorded through the API).',
        updated_at: 'When the row last changed; equal to created_at for a captured row.',
        deleted_at: 'When a logged row was deleted; null while it is live, and always null for a captured row.',
      },
    },
    interaction_participants: {
      label: 'Interaction participants',
      description:
        'Who took part in an interaction, by identity and role, with the display name the channel gave for the address.',
      columns: {
        interaction_id: 'The interaction.',
        identity_id: 'The address that took part.',
        role: 'from, to, cc or bcc.',
        name: 'The display name the channel gave for this address in this role (as written on the message); null when it gave none.',
      },
    },
    calendar_events: {
      label: 'Calendar events',
      description:
        'A meeting on a calendar, as a calendar provider reports it: one row for its whole life, moved when it is rescheduled and marked when it is cancelled. Who attends is in calendar_event_attendees.',
      columns: {
        title: 'What the meeting is called; null when the provider gave none.',
        start_at: 'When it starts. For an all-day event, the first day at 00:00 UTC.',
        end_at: 'When it ends, never before start_at. For an all-day event, the day after the last at 00:00 UTC.',
        all_day: 'Whether it is an all-day event.',
        status: 'confirmed, tentative or cancelled. A cancelled meeting keeps its row.',
        location: 'Where it is, often a video link; null when none was given.',
        ical_uid:
          'The iCalendar UID, which is how one meeting reported by two providers is one row; null when none was given.',
        booked_at:
          'When the meeting was booked: the earliest creation time a provider reported, else when it was first seen. Use this, not created_at, for "booked since".',
      },
    },
    calendar_event_attendees: {
      label: 'Calendar event attendees',
      description:
        'Who attends a calendar event, by identity: the contact behind an attendee is found through the identity.',
      columns: {
        event_id: 'The calendar event.',
        identity_id: 'The address that attends.',
        role: 'organizer or attendee; a calendar event has at most one organizer.',
        response: 'needs_action, accepted, declined or tentative.',
        name: 'The display name the provider gave; null when it gave none.',
      },
    },
    calendar_event_sources: {
      label: 'Calendar event sources',
      description:
        'The connections that report a calendar event, each with the id the provider uses for it. An event reported by two providers has two.',
      columns: {
        event_id: 'The calendar event.',
        connection_id: 'The connection that reports it.',
        external_id: "The provider's id for the meeting in that connection.",
      },
    },
    files: {
      label: 'Files',
      description:
        'A stored file (an attachment or an upload). The bytes live in the object store; this row describes them.',
      columns: {
        name: 'The file name.',
        mime_type: 'The media type.',
        size_bytes: 'Size in bytes.',
        sha256: 'SHA-256 of the content, lowercase hex.',
        storage_key:
          'Secret: the object-store key of the bytes. Never returned; download through the file content operations.',
      },
    },
    message_attachments: {
      label: 'Message attachments',
      description: 'The attachments of a message, in order, with the state of fetching each file.',
      columns: {
        message_id: 'The message the attachment belongs to.',
        position: "The attachment's place in the message, from 0.",
        file_id: 'The stored file; null until the bytes are fetched.',
        type: 'image, file, video or audio.',
        name: 'The attachment name as sent.',
        mime_type: 'The media type as sent.',
        size_bytes: 'Size in bytes as sent.',
        inline: 'True when the attachment is embedded in the body (for example an inline image).',
        content_id: 'The Content-ID that the body uses to refer to an inline attachment.',
        fetch_status: 'stored, pending, failed or skipped.',
        fetch_metadata: 'Provider details about the fetch, as JSON.',
        fetch_error: 'Why the fetch failed, when it did.',
      },
    },
    notes: {
      label: 'Notes',
      description:
        'A Markdown note: research, context or a record of a conversation. A note belongs to nothing by itself; link it to other records through associations.',
      columns: {
        title: 'Optional short title.',
        content: 'The note body, Markdown.',
      },
    },
    tags: {
      label: 'Tags',
      description: 'A named list. Records join a list through associations; a tag holds no members itself.',
      columns: {
        name: 'The list name, 1 to 100 characters; unique among live tags, ignoring case.',
        description: 'Optional: what belongs in the list.',
      },
    },
    pipelines: {
      label: 'Pipelines',
      description:
        'A named sales process of the organisation, configuration under /meta/v1. It holds ordered stages; deals sit in one of them.',
      columns: {
        name: 'The pipeline name, 1 to 100 characters; unique among live pipelines, ignoring case.',
      },
    },
    pipeline_stages: {
      label: 'Pipeline stages',
      description:
        'One step of a pipeline. Its kind says whether a deal in it is open, won or lost; its position orders the stages. Configuration under /meta/v1, covered by the pipelines scopes.',
      columns: {
        pipeline_id: 'The pipeline the stage belongs to; fixed when the stage is created.',
        name: 'The stage name, 1 to 100 characters; unique among the live stages of the pipeline, ignoring case.',
        kind: 'Whether a deal in this stage is open, won or lost; fixed when the stage is created.',
        position:
          "The stage's place in the pipeline order, an integer from 0; stages are shown by ascending position, ties by id. Leave gaps (10, 20, 30) so a stage can be inserted between.",
      },
    },
    deals: catalogText(dealsDeclaration),
    connections: {
      label: 'Connections',
      description:
        "An account connected to Vibase, under /meta/v1: a mailbox through its owner's Google account, or an address connected to an installed connector (schema.get lists the connectors). Read it and disconnect it; a Google mailbox is connected in the browser (connections.authorize), a connector's address with connections.create. Sync state is read from syncing, last_synced_at and last_error_code.",
      columns: {
        provider: 'The provider of the account: google, or the provider id of the connector that connected it.',
        connector: CONNECTOR_DESCRIPTION,
        capabilities: CAPABILITIES_DESCRIPTION,
        account_id:
          "The provider's stable id for the account (Google's sub), not the address, which can change. Unique among live connections.",
        identity_id: "The own identity that is the connected mailbox's address.",
        owner_id: 'The user who owns the connection now. A reconnect of the same account by another person moves it.',
        status:
          'active works; reauth_required when the provider refused the stored grant; suspended when the owner is no longer admitted. A reconnect makes it active again.',
        granted_scopes: 'The OAuth scopes the person granted at the provider, as a JSON array.',
        connected_at: 'When the connection was made or last reconnected.',
        exclude_group_addresses:
          'Whether mail from group addresses is left out of capture. True by default for a new connection; applied from CHN407 on.',
        exclude_personal_domains:
          'Whether mail from personal-mail domains is left out of capture. True by default for a new connection; applied from CHN407 on.',
        contact_creation:
          'Which captured mail gives an address a contact: sent (the default for a new connection) gives one only to the to, cc and bcc recipients of mail this mailbox sent, never to an address that is also the sender of that message; sent_and_received gives every counterparty one; none gives nobody one. An address that gets no contact is still recorded, as an unattached identity, and is promoted when a later capture qualifies it. It applies to mail captured from now on; changing it never removes or detaches a contact.',
        ...CALENDAR_SETTING_DESCRIPTIONS,
      },
      derived: {
        last_synced_at:
          'When the mailbox was last brought up to date; null until a sync has finished. Derived from the sync cursor, read-only.',
        last_error_code:
          'A short code for the last sync failure; null when the last run was fine or none ran. Derived from the sync state, read-only.',
        syncing: SYNCING_DESCRIPTION,
        disconnected_at: DISCONNECTED_AT_DESCRIPTION,
        calendar_last_synced_at: CALENDAR_LAST_SYNCED_DESCRIPTION,
        calendar_last_error_code: CALENDAR_LAST_ERROR_DESCRIPTION,
      },
    },
    connection_purges: {
      label: 'Connection purges',
      description:
        'One removal of a mailbox and the mail only it brought, under /meta/v1: which account, who asked, how far it is and, once done, how much went (counts, never content). Read-only; a purge record is never deleted. At most one unfinished purge per account.',
      columns: {
        provider: 'The provider of the purged account.',
        account_id: "The provider's stable id for the account whose mail is removed.",
        connection_id: 'The connection the purge was asked on.',
        mailbox: "The mailbox's address.",
        status: 'queued until it starts, running while it removes mail, done once nothing of the mailbox is left.',
        counts: 'How much went, as a JSON object with one number per kind; null until done.',
        progress: 'The running tallies of the purge; internal, never returned.',
        lease_until: "When the current run's lease lapses; internal, never returned.",
        lease_token: 'Identifies the run holding the lease; internal, never returned.',
        last_error_code: "The class of the last run's failure; read as failure.code, internal otherwise.",
        last_error_at: 'When the last run failed; read as failure.at, internal otherwise.',
        failures: 'How many runs in a row have failed; read as failure.attempts, internal otherwise.',
        retry_at: 'When the job may be claimed again after a failure; read as failure.retry_at, internal otherwise.',
        finished_at: 'When the purge finished; null until done.',
        created_by: 'The person who asked for the purge.',
      },
      derived: { failure: JOB_FAILURE_DESCRIPTION },
    },
    erasures: {
      label: 'Erasures',
      description: `One erasure of one person's data, under /meta/v1: which contact and identity ids went, who asked and when it finished. Ids only, never a name, address or content. Read-only; an erasure record is never deleted. At most one unfinished erasure per contact. ${OUT_OF_REACH} ${LEFT_TO_YOU}`,
      columns: {
        contact_id: 'The contact the erasure was asked for; internal, never returned (it is the first of contact_ids).',
        contact_ids: 'The ids of the person’s contacts: the one asked for first, then every contact merged into it.',
        identity_ids: 'The ids of the person’s identities.',
        status: 'queued until the work is finished, done once it is.',
        progress: 'The running state of the erasure; internal, never returned.',
        lease_until: "When the current run's lease lapses; internal, never returned.",
        lease_token: 'Identifies the run holding the lease; internal, never returned.',
        last_error_code: "The class of the last run's failure; read as failure.code, internal otherwise.",
        last_error_at: 'When the last run failed; read as failure.at, internal otherwise.',
        failures: 'How many runs in a row have failed; read as failure.attempts, internal otherwise.',
        retry_at: 'When the job may be claimed again after a failure; read as failure.retry_at, internal otherwise.',
        finished_at: 'When the erasure finished; null until done.',
        created_by: 'The person who asked for the erasure.',
      },
      derived: { failure: JOB_FAILURE_DESCRIPTION },
    },
    connection_capture_labels: {
      label: 'Connection capture labels',
      description:
        "The Gmail label ids a connection captures, one row each: INBOX and SENT by default, never none. They are part of the connection record (capture_labels), which embeds them sorted; a connection's settings rows stay with it when it is disconnected.",
      columns: {
        connection_id: 'The connection these labels belong to.',
        label_id:
          "A Gmail label id (for example INBOX, SENT or Label_123); unique per connection. Ids are Gmail's stable ids, not names.",
      },
    },
    blocked_senders: {
      label: 'Blocked senders',
      description:
        "The blocklist: addresses and domains whose mail is not captured, for the whole instance (connection_id null; applied to every connection and every form) or for one mailbox (connection_id set; applied to that connection's capture only). Instance-wide entries are set by an owner, a mailbox's by the person who owns it; lifted entries stay as history.",
      columns: {
        connection_id:
          "The connection (mailbox) the entry applies to; null: the whole instance. A connection's list in its record is its live rows here.",
        kind: 'address (a full email address) or domain (a bare hostname).',
        value:
          'The blocked address or domain, trimmed and lowercase; one live entry per scope (connection_id or none), kind and value.',
      },
    },
    forms: {
      label: 'Forms',
      description:
        "A website form the workspace accepts submissions from: its name, the public id a site embeds, whether it is enabled, which submitted field is the email, the phone and the contact's name, and the consent text shown beside it. Each form is also an agent (the row of agents with the same id) that every capture from the form is attributed to; it holds no scopes and no credential. Set up by a workspace owner, signed in; deleted forms stay as history and their public id is never reused.",
      columns: {
        name: "The form's name; unique among live forms, ignoring ASCII case. Also the name of its agent.",
        public_id:
          'The id a website embeds: frm_ and 26 lowercase base32 characters, minted by the vault, never changed and never reused.',
        enabled: 'Whether the form accepts submissions; a disabled form is kept and refused.',
        email_field:
          "The key of the submitted payload that holds the submitter's email address, or null; at least one of email_field and phone_field is set.",
        phone_field: "The key of the submitted payload that holds the submitter's phone number, or null.",
        name_field: "The key of the submitted payload that holds the submitter's name, or null.",
        consent_text:
          'The consent wording the site shows beside the form (1 to 2000 characters), or null; copied onto each submission so a later edit does not rewrite it.',
        challenge:
          "The visitor check a submission must pass: 'none' (no check; the honeypot, origin allow-list, blocklist and rate limits still apply) or 'turnstile' (Cloudflare Turnstile). Existing forms keep 'turnstile'; a new form defaults to 'none'.",
      },
    },
    form_allowed_origins: {
      label: 'Form allowed origins',
      description:
        'The browser origins (scheme, host and port, no path) allowed to post to a form, one row each; none by default, which admits no browser origin. Carried in the form record as allowed_origins, replaced whole by forms.create and forms.update.',
      columns: {
        form_id: 'The form this origin belongs to.',
        origin: 'An exact origin such as https://example.com; unique per form, no wildcards.',
      },
    },
    action_requests: {
      label: 'Action requests',
      description:
        'A proposed change awaiting review: a registered operation with its arguments, who proposed it and why. A person or agent with write on the target resource approves it (the operation then runs as the approver), rejects it, or the proposer withdraws it.',
      columns: {
        operation: 'The registered operation the request proposes (for example tasks.update).',
        arguments: "The operation's flat arguments as proposed, as JSON. Never changed after creation.",
        edited_arguments:
          'The complete replacement arguments a reviewer approved instead, as JSON; null unless approved with an edit.',
        status:
          'pending, approved (an enqueued operation is queued, not yet run), rejected, withdrawn, expired, superseded, executed or failed.',
        reason: 'Why the proposer asks for this change, plain text.',
        evidence: 'The messages and interactions the proposal rests on, as a JSON array of { type, id }.',
        contact_id: 'Context: the contact the request is about; not an input of the operation.',
        thread_id: 'Context: the thread the request is about; not an input of the operation.',
        interaction_id: 'Context: the interaction the request is about; not an input of the operation.',
        dedup_key:
          'At most one pending request per key: the same proposer replaces its earlier one, another proposer is refused.',
        expires_at: 'When a pending request stops being approvable.',
        decided_by:
          'The principal (user or agent) that approved, rejected or withdrew it, or the system when it expired.',
        decided_at:
          "Approved at, when the decision was made (approved, rejected or withdrawn; null while pending). For an approval of an enqueued operation it is the instant its execution was queued: the execution's created_at equals it.",
        decision_reason: "The reviewer's reason, when given.",
        superseded_by_id: 'The request that replaced this one, when it was superseded.',
        target_summary:
          "One line the vault wrote when the request was created, saying what it asks for as proposed: the operation, the target record's name (quoted, shortened) and the changed fields; for a send, the mailbox and recipients. Not rewritten by an edited approval; null on a request created before the column existed.",
      },
      derived: {
        proposer_kind:
          'user, agent or system: what kind of principal proposed the request, read from the principals now. Derived, read-only.',
        proposer_name:
          "The proposer's name as registered now: a user's name (else email) or an agent's name; null for the system. An agent's name may be chosen by whoever registered it. Derived, read-only.",
        proposer_acting_for:
          'For a delegated agent, the name (else email) of the member it acts for; null otherwise. Derived, read-only.',
        sending_mailbox:
          "For a messages.send request, the address of the connected mailbox its connection_id names, whatever the connection's status; null for other operations and when the connection is gone. Derived, read-only.",
        execution_id:
          "The execution the approval created, from the execution's own link to the request (an inline approval's is already done); null until the request is approved. Derived, read-only.",
        result:
          "The execution's result when it is done: the events an inline operation wrote ({ events: [{ type, resource_type, resource_id }] }) or what a queued one returned, as JSON; null otherwise. Derived, read-only.",
        error_code:
          'Why the execution failed (the same code as on the execution); null unless it failed. Derived, read-only.',
        error_message: 'The failure sentence of the failed execution; null unless it failed. Derived, read-only.',
        executed_at:
          'When the execution finished (its done_at); null until it is done, and for a failed one. Derived, read-only.',
      },
    },
    action_executions: {
      label: 'Action executions',
      description:
        'The durable run of an operation that talks to the outside world (an enqueued operation), created when a direct call or an approved action request authorises it. Vibase runs it with retries and reconciliation; the row holds its status, final arguments and outcome. Read through action_executions.list and .get, which show you the executions whose operation you may read.',
      columns: {
        connection_id: 'The authorised sending connection, null for executions without a connection.',
        created_by: 'The principal that asked: the proposer for an approved request, the caller for a direct call.',
        authorised_by: 'The principal whose authority it runs under: the approver, or the caller for a direct call.',
        action_request_id:
          'The approved action request this executes; null for a direct call. At most one execution per request.',
        operation: 'The enqueued operation (for example messages.send).',
        arguments: "The operation's final arguments, as JSON, fixed when it was authorised.",
        resolution:
          'What was resolved when it was authorised (a reply anchor, a connection), as JSON. Internal; not returned by the API.',
        status: 'queued (waiting or between attempts), claimed (an attempt is running), done or failed.',
        client_ref: 'The identifier Vibase gave the outgoing item, the same on every attempt; internal.',
        idempotency_key:
          'The key a direct caller chose: the same key and arguments answer the same execution. Unique per caller; null for an approved request.',
        input_hash: 'A SHA-256 of the operation and its canonical arguments, to recognise a repeated key; internal.',
        deadline_at:
          'When an execution that was never attempted stops being attempted (ten minutes after authorisation).',
        dispatched_at: 'When the last attempt reached the provider; internal.',
        created_at:
          "Queued at: when it was queued, the moment it was authorised. For an approved action request that is the approval, equal to the request's decided_at (approved at); for a direct call, the call.",
        done_at:
          'Executed at: when it finished, done or failed; null while queued or claimed. Sort by it with sort=done_at&order=desc for the latest executed; unfinished executions sort last in desc.',
        attempts: 'How many attempts were started (at most five); internal.',
        next_attempt_at: 'When the next attempt is due; internal.',
        lease_until: "When the running attempt's lease lapses; internal.",
        lease_token: 'Identifies the runner holding the lease; internal, never returned.',
        last_error_code: "The class of the last attempt's failure, while it is retried; internal.",
        result: 'What the operation produced, as JSON; null until done.',
        error_code:
          'Why it failed: reauth_required, permission_missing, anchor_missing, provider_rejected, outcome_unknown, attempts_exhausted or deadline_passed.',
        error_message: "Vibase's sentence for the failure; never a provider's own text.",
      },
    },
    associations: {
      label: 'Associations',
      description:
        'Links between any two records of associable tables (a file links to a contact or a company this way), stored once and undirected. Each end is a table name plus a record id (there is no foreign key; Vibase checks both ends exist). The record_links view reads any link from either side: association_id, type, record_id, linked_type, linked_id, relation, created_by, created_at.',
      columns: {
        a_type: 'Table of the first end; the lower of the two ends in canonical order.',
        a_id: 'Record id of the first end.',
        b_type: 'Table of the second end.',
        b_id: 'Record id of the second end.',
        relation: 'The kind of link, a row of association_relations; only related_to exists today.',
      },
    },
  },
}
