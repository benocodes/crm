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
/** The rows of `connection_providers`: connections. */
export const CONNECTION_PROVIDERS = ['google'] as const
/** The rows of `association_relations`: associations ([[CORE135]] D16). */
export const ASSOCIATION_RELATIONS = ['related_to'] as const
/** The rows of `message_categories` ([[CORE135]] D13a): what a send is. Nothing reads it until the send rail takes a category (CORE853). */
export const MESSAGE_CATEGORIES = ['outreach', 'service'] as const
