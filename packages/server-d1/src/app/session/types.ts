// The shapes the session seam and the vault's own answers share ([[UI30]] D4, D8; moved from `src/connect/` by [[UI443]] D4). Dependency-free: no React, no Preact. Every string is data, never markup.

/** `GET /.well-known/vibase` (the fields the page reads). */
export interface Discovery {
  api?: string
  /** The MCP endpoint, once the MCP adapter advertises one ([[API106]] D17); absent until then. */
  mcp?: string
  auth: {
    provider: string
    issuer: string
    cli_client_id: string | null
    publishable_key: string | null
  } | null
}

export interface Me {
  principal: { id: string; kind: 'user' | 'agent' }
  user: { id: string; email: string; name: string | null; email_verified: boolean } | null
  agent: {
    id: string
    name: string
    delegated_by: string | null
    auth_client_id: string | null
    auth_subject: string | null
  } | null
  client_id: string | null
  memberships: { organization_id: string; organization_name: string; role: 'owner' | 'member' }[]
  active_organization: { id: string; role: 'owner' | 'member' | null; scopes: string[] } | null
}

export interface AgentRecord {
  id: string
  name: string
  scopes: string[]
  disabled_at: string | null
  created_at: string
  auth_subject: string | null
  auth_client_id: string | null
  delegated_by: string | null
}

/** [[CHN737]] D8: `GET /connector-settings/gmail`'s view. A secret is only `set` and `usable`, never a value. */
export interface GmailSettingsView {
  connector: 'gmail'
  source: 'deployment' | 'database' | 'none'
  settings: {
    client_id: string | null
    topic_name: string | null
    push_subscription: string | null
    push_service_account: string | null
  }
  secrets: { client_secret: { set: boolean; usable: boolean } }
  status: { configured: boolean; push: boolean; problems: string[] }
  instance: { ready: boolean; missing: string[] }
  redirect_uri: string
  push_endpoint: string
  /** The Gmail connections that are not disconnected. */
  connections: number
  updated_at: string | null
  updated_by: string | null
}

/** [[CHN737]] D9: the body of `PUT /connector-settings/gmail`. */
export interface GmailSaveBody {
  settings: {
    client_id: string | null
    topic_name: string | null
    push_subscription: string | null
    push_service_account: string | null
  }
  secrets?: { client_secret: string }
  confirm_reconnect?: true
}

/** [[UI459]] D6: the fields of a form (`forms.list`) the Agents page reads: its id is its agent's id. */
export interface FormRecord {
  id: string
  name: string
}

/** [[UI467]] D2: the fields of a connection record (`connections.list`) the Connected accounts page reads. */
export interface ConnectionRecord {
  id: string
  /** [[CHN861]]: the mailbox is every row with the same `provider` and `account_id` ([[CHN857]] D5). */
  provider: string
  account_id: string
  created_at: string
  /** [[CHN857]] D4: set once disconnected, never told by `status` (870.24). */
  disconnected_at?: string | null
  owner_id: string
  identity_id: string
  status: string
  last_synced_at?: string | null
  last_error_code?: string | null
  /** [[CHN1072]] D22: the id of the installed connector that owns this connection; absent or null for a Gmail connection. */
  connector?: string | null
  /** [[UI827]] D1, D7: a sync is running or about to start. Absent from an older server, which reads as not syncing. */
  syncing?: boolean
  /** [[UI468]] D7: the capture settings, present on every record the API returns (the list's rows carry them too). */
  capture_labels?: string[]
  blocked_senders?: Array<{ kind: 'address' | 'domain'; value: string }>
  exclude_group_addresses?: boolean
  exclude_personal_domains?: boolean
  contact_creation?: 'sent' | 'sent_and_received' | 'none'
  /** [[CHN986]] ([[CHN983]] D1, D4, D16): the Google Calendar half of a connection. */
  granted_scopes?: string[]
  capture_private_events?: boolean
  capture_internal_events?: boolean
  capture_events_without_contact?: boolean
  calendar_last_error_code?: string | null
}

/** [[CHN861]]: the counts of a finished purge ([[CHN857]] D18) the page shows. */
export interface PurgeCounts {
  messages_removed: number
  messages_detached: number
  threads_removed: number
  files_removed: number
}

/** [[CORE932]]: what a purge or an erasure that keeps failing says of itself; null (or absent, on a create's answer) while nothing failed. The page reads only that it is there. */
export interface JobFailure {
  code: string
  at: string
  attempts: number
  retry_at: string
}

/** [[CHN861]]: the fields of a `connection_purges` record the Connected accounts page reads. */
export interface ConnectionPurgeRecord {
  id: string
  provider: string
  account_id: string
  status: 'queued' | 'running' | 'done'
  /** `null` until done. */
  counts: PurgeCounts | null
  created_at: string
  finished_at: string | null
  failure?: JobFailure | null
}

/** The seam over Clerk's browser SDK ([[UI30]] D4): the page logic never touches `window.Clerk`. */
export interface SessionSeam {
  /** Loads the SDK and the session. Not called when sign-in is unavailable. */
  load(): Promise<void>
  isSignedIn(): boolean
  /** A session token for one request; never cached by the page. */
  getToken(): Promise<string | null>
  /** Re-reads the session from Clerk; true while it is still active. */
  recheckSession(): Promise<boolean>
  /** Sends the person to sign in and back to `redirectUrl` (Clerk; Better Auth's `/app/sign-in` takes the seam's `returnPath` instead). */
  redirectToSignIn(redirectUrl: string): Promise<void>
  signOut(): Promise<void>
  /** Clerk's user-profile page, when the SDK knows it. */
  profileUrl(): string | null
}

// [[CORE880]], [[CORE921]]: the erasure operations' answers, as much as the page reads ([[CORE875]] D11 and D19 as amended). The browser bundle never imports
// `@vibase/api`, so these are written by hand.

/** D11's counts (921.6): a number per record type to erase and to keep, and what is cleared from what is kept. */
export interface ErasureCounts {
  erase: Record<string, number>
  keep: Record<string, number>
  cleared: Record<string, number>
}

export interface ErasurePreview {
  person: {
    contact_id: string
    name: string | null
    identities: { id: string; kind: string; value: string }[]
  }
  team: { identity_id: string; kind: string; value: string }[]
  outside: { identity_id: string; kind: string; value: string; contact_name: string | null }[]
  counts: ErasureCounts
  blockers: {
    archived_references: { object: string; field: string; count: number }[]
    connections: { identity_id: string; connection_id: string }[]
  }
  queued_ahead: { purges: number; erasures: number }
}

export interface ErasureRecord {
  id: string
  status: 'queued' | 'done'
  created_by: string
  created_at: string
  failure?: JobFailure | null
}

/** 921.9: exactly these three fields; any other is refused. */
export interface ErasureRequest {
  contact_id: string
  confirm: string
  expected_counts: ErasureCounts
}

export interface ContactMatch {
  id: string
  name: string | null
}

export interface IdentityMatch {
  id: string
  contact_id: string | null
}
