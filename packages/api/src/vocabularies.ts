// [[CORE773]] D8: the open vocabularies as the code knows them, one list each, read by every schema over those values and pinned equal to the rows of
// its reference table (`vocabularies.integration.d1.test.ts`). The database opens so a new value is an INSERT; the API stays closed to a value the code
// does not know, so a new one is added here in the same change as its genesis row (genesis is frozen, so a numbered migration) and the adapter that produces it.

/** The rows of `channels`: threads, messages and interactions. */
export const CHANNELS = ['email', 'form', 'linkedin', 'x', 'github', 'discord', 'phone', 'video', 'in_person'] as const
/** The rows of `message_kinds`: messages. */
export const MESSAGE_KINDS = ['message', 'reaction'] as const
/** The rows of `interaction_kinds`: interactions. */
export const INTERACTION_KINDS = [
  'message',
  'reaction',
  'meeting',
  'call',
  'dm',
  'follow',
  'connection_request',
  'connection_accepted',
  'comment',
] as const
/**
 * The interaction kinds that can be logged ([[CORE135]] D2): every kind that does not point at a message. The same rule as the `interactions_logged_points_nowhere` CHECK
 * (`kind NOT IN` the message kinds), which a test holds equal on the database.
 */
export const LOGGABLE_INTERACTION_KINDS = INTERACTION_KINDS.filter(
  (kind): kind is Exclude<(typeof INTERACTION_KINDS)[number], (typeof MESSAGE_KINDS)[number]> =>
    !(MESSAGE_KINDS as readonly string[]).includes(kind),
)
/** The provider of the built-in Gmail and Google Calendar connections: the one `connection_providers` row core seeds. */
const BUILT_IN_PROVIDER = 'google'
/** The rows of `connection_providers`: connections. */
export const CONNECTION_PROVIDERS = [BUILT_IN_PROVIDER] as const
/**
 * The channels a connector may carry ([[CHN1066]] D4, 1066.37): `form` is core's own and no connector carries it. A type-level test
 * (`connector-channels.typecheck.ts`) holds `@vibase/connector`'s channel type equal to this list.
 */
export const CONNECTOR_CHANNELS = ['email'] as const
/** What a connection can do ([[CHN1069]] D12): the kit's `CAPABILITIES`, which the kit's own runtime list and a test here hold equal (the kit cannot be imported by `@vibase/api` at runtime). */
export const CONNECTOR_CAPABILITIES = ['capture', 'send', 'bulk_send', 'delivery_events'] as const
/** The names no connector or provider id may take ([[CHN1066]] D7, 1066.37): the built-in provider, Gmail's `connector_settings` key and core's form channel. */
export const RESERVED_PROVIDER_NAMES = [BUILT_IN_PROVIDER, 'gmail', 'form'] as const
/** The rows of `association_relations`: associations ([[CORE135]] D16). */
export const ASSOCIATION_RELATIONS = ['related_to'] as const
/** The rows of `message_categories` ([[CORE135]] D13a): what a send is, the `category` of `messages.send`. */
export const MESSAGE_CATEGORIES = ['outreach', 'service'] as const
