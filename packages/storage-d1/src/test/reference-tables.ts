/**
 * The CRM reference tables ([[CORE721]] D13, [[CORE773]] D11): instance-wide vocabularies whose rows genesis seeds (schema, not data). No
 * `organization_id` or attribution columns, no operation reads or writes them, and test kits never empty them. One list, read by `clearD1`
 * and the conventions test.
 */
export const CRM_REFERENCE_TABLES: readonly string[] = [
  'identity_kinds',
  'channels',
  'message_kinds',
  'interaction_kinds',
  'connection_providers',
]
