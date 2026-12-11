import { ScopeSet } from '../scopes.js'

export type Role = 'owner' | 'member'
/** Per scope: does a plain member hold it, and may an agent be granted it ([[CORE3]] D8). */
export type ScopePolicy = Readonly<Record<string, { member: boolean; agentGrantable: boolean }>>

/**
 * One row per declared scope. A catalog test requires the keys to equal the registry's declared scopes, so a
 * spec that declares a scope must classify it here. Downstream rows are pinned in the CORE3 plan (C9).
 */
export const SCOPE_POLICY: ScopePolicy = {
  'tasks:read': { member: true, agentGrantable: true },
  'tasks:write': { member: true, agentGrantable: true },
  'tasks:request_approval': { member: true, agentGrantable: true },
  'contacts:read': { member: true, agentGrantable: true },
  'contacts:write': { member: true, agentGrantable: true },
  'contacts:request_approval': { member: true, agentGrantable: true },
  'companies:read': { member: true, agentGrantable: true },
  'companies:write': { member: true, agentGrantable: true },
  'companies:request_approval': { member: true, agentGrantable: true },
  // Messaging ([[CORE25]] D25): the privacy split - who talked to whom (interactions), what was said (messages, threads), the bytes (files).
  'interactions:read': { member: true, agentGrantable: true },
  // [[CORE847]] ([[CORE135]] D4): logging touches. No `request_approval`: a log has no effect outside Vibase.
  'interactions:write': { member: true, agentGrantable: true },
  // Meetings ([[CORE980]] D11), apart from mail and touches. Read only: capture writes them, and no operation does.
  'calendar_events:read': { member: true, agentGrantable: true },
  // [[API514]] D4, [[API516]]: the subject level of messages and threads; `messages:read` (the content) implies it.
  'messages:read_metadata': { member: true, agentGrantable: true },
  'messages:read': { member: true, agentGrantable: true },
  'messages:write': { member: true, agentGrantable: true },
  'messages:request_approval': { member: true, agentGrantable: true },
  'files:read': { member: true, agentGrantable: true },
  // Associations ([[CORE62]] D11): linking needs the grant plus read on both endpoint types, checked by the operation.
  'associations:read': { member: true, agentGrantable: true },
  'associations:write': { member: true, agentGrantable: true },
  'associations:request_approval': { member: true, agentGrantable: true },
  // Notes ([[CORE74]] D8): any holder of notes:write may edit any note.
  'notes:read': { member: true, agentGrantable: true },
  'notes:write': { member: true, agentGrantable: true },
  'notes:request_approval': { member: true, agentGrantable: true },
  // Tags ([[CORE129]] D6): tagging a record is associations:write plus read on both ends, so tags:write is only for managing lists.
  'tags:read': { member: true, agentGrantable: true },
  'tags:write': { member: true, agentGrantable: true },
  'tags:request_approval': { member: true, agentGrantable: true },
  // Deals and pipelines ([[CORE130]] D16): `pipelines:*` also covers the stages. deals:write alone files and moves a deal; the vault validates the stage.
  'deals:read': { member: true, agentGrantable: true },
  'deals:write': { member: true, agentGrantable: true },
  'deals:request_approval': { member: true, agentGrantable: true },
  'pipelines:read': { member: true, agentGrantable: true },
  'pipelines:write': { member: true, agentGrantable: true },
  'pipelines:request_approval': { member: true, agentGrantable: true },
  // Action requests ([[AGT8]] D7, D38): the queue is read under its own scope; proposing and deciding follow the target resource (no global write or decide).
  'action_requests:read': { member: true, agentGrantable: true },
  // Connections ([[CHN5]] D20): members connect their own mailboxes; writing needs a person at Google's consent screen, so it is human-only.
  'connections:read': { member: true, agentGrantable: true },
  'connections:write': { member: true, agentGrantable: false },
  // The workspace blocklist ([[CHN406]] D9): members and agents may read it; changing it is the owner's, human-only, and not proposable (no request_approval).
  'blocked_senders:read': { member: true, agentGrantable: true },
  'blocked_senders:write': { member: false, agentGrantable: false },
  // Forms ([[CHN420]] D12): members and agents may read them; opening, changing or closing a public write path is the owner's, human-only, and not proposable (no request_approval).
  'forms:read': { member: true, agentGrantable: true },
  'forms:write': { member: false, agentGrantable: false },
  // The event feed ([[API6]] D4): history of everything the caller may also read; each event is additionally filtered by its resource's own read scope.
  'events:read': { member: true, agentGrantable: true },
  // Webhook subscriptions ([[API7]] D2): integration plumbing, administered by owners and by the agent that owns one. Members never hold them (an endpoint may embed a token); no request_approval (a create answers a secret once).
  'webhooks:read': { member: false, agentGrantable: true },
  'webhooks:write': { member: false, agentGrantable: true },
  // Schema discovery ([[API63]] D8): designing against the schema is expected agent work.
  'schema:read': { member: true, agentGrantable: true },
  // Administration ([[CORE3]] D8, D15): humans only. Members read; only owners write agents. On Clerk memberships are read-only (Clerk is the source of truth, [[CORE3]] D1);
  // `members:write` ([[CORE288]] P1) is the built-in provider's membership administration: owner-held, never a member or agent scope.
  'members:read': { member: true, agentGrantable: false },
  'members:write': { member: false, agentGrantable: false },
  'agents:read': { member: true, agentGrantable: false },
  'agents:write': { member: false, agentGrantable: false },
  // Invitations ([[CORE245]] P1): owner-held and human-only, like agents:write. They live in the control plane; no agent ever holds them, and a member cannot read who was invited.
  'invitations:read': { member: false, agentGrantable: false },
  'invitations:write': { member: false, agentGrantable: false },
  // First-party OAuth clients ([[CORE627]] D3): owner-held and human-only, like invitations. They live in the control plane; no agent and no dynamically registered client ever holds them.
  'oauth_clients:read': { member: false, agentGrantable: false },
  'oauth_clients:write': { member: false, agentGrantable: false },
  // The control-plane audit log ([[CORE261]] P2): owner-held, never a member scope; an owner may grant it to an agent, but it is not in any default grant (`NOT_DEFAULT_GRANT`). No write scope: only the control store writes the log.
  'audit:read': { member: false, agentGrantable: true },
}

/**
 * [[CORE315]] D24: a custom object's three scopes, `<key>__c:read|write|request_approval`, are classified by this RULE, not by rows of `SCOPE_POLICY` (a deployment's objects cannot be rows in the vault's code): members hold them, they are
 * agent-grantable, and they are in the default grant of a newly registered client, like the business records they are (principle 8). The rule applies to a scope the registry declares; a stored agent grant does not gain them (an owner adds them).
 */
const CUSTOM_SCOPE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*__c:(?:read|write|request_approval)$/
export const isCustomScope = (scope: string): boolean => CUSTOM_SCOPE.test(scope)
const CUSTOM_RULE = { member: true, agentGrantable: true } as const
/** The classification of a scope: its `policy` row, else the custom-object rule, else none (fail closed). */
const classify = (scope: string, policy: ScopePolicy): { member: boolean; agentGrantable: boolean } | undefined =>
  Object.hasOwn(policy, scope) ? policy[scope] : isCustomScope(scope) ? CUSTOM_RULE : undefined

export { SCOPE_DESCRIPTIONS } from './scope-descriptions.js'
import { NOT_DEFAULT_GRANT } from './scope-areas.js'

/** Owner: every declared scope. Member: declared scopes flagged `member`; no entry means not granted (fail closed). */
export function scopesForRole(role: Role, declared: readonly string[], policy: ScopePolicy = SCOPE_POLICY): ScopeSet {
  // [[AGT8]] D31: closed under write => request_approval, whatever the policy rows say.
  if (role === 'owner') return ScopeSet.closed(declared, declared)
  return ScopeSet.closed(
    declared.filter((s) => classify(s, policy)?.member === true),
    declared,
  )
}

export function isAgentGrantable(scope: string, policy: ScopePolicy = SCOPE_POLICY): boolean {
  return classify(scope, policy)?.agentGrantable === true
}

export function grantableScopes(declared: readonly string[], policy: ScopePolicy = SCOPE_POLICY): string[] {
  return declared.filter((s) => isAgentGrantable(s, policy)).sort()
}

/** Throws for a scope that is not declared-and-grantable. Unknown scopes are the caller's concern. */
export function assertAgentGrantable(
  scopes: readonly string[],
  declared: readonly string[],
  policy: ScopePolicy = SCOPE_POLICY,
): void {
  for (const s of scopes) {
    if (declared.includes(s) && !isAgentGrantable(s, policy)) throw new Error(`scope not grantable to an agent: ${s}`)
  }
}

// One source ([[UI449]] D2): the leaf, so the consent page can embed it.
export { NOT_DEFAULT_GRANT } from './scope-areas.js'

/** What a dynamically registered client or a default agent holds when nothing narrower is asked: the grantable scopes minus `NOT_DEFAULT_GRANT`. */
export function defaultGrantScopes(declared: readonly string[], policy: ScopePolicy = SCOPE_POLICY): string[] {
  return grantableScopes(declared, policy).filter((s) => !NOT_DEFAULT_GRANT.includes(s))
}
