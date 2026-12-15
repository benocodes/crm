import { z } from 'zod'
import { DeclarationError, KEY_SUFFIX, type ObjectDeclaration } from './declaration.js'
import { EXTENSIBLE_OBJECTS, type ExtendDeclarations } from './extend.js'

// The `drop` section of the schema file ([[CORE1042]] D1): the only way a live `__c` object or field is removed. `objects` names custom objects (`define` keys); `fields` is keyed by a custom object (its field names as `define` writes
// them) or by one of the four extensible built-ins (their `<name>__c` fields). Plain data, validated here; apply gives it its meaning (`planApply`), the Worker's own parser accepts it and gives it none.

export interface DropDeclarations {
  objects: string[]
  fields: Record<string, string[]>
}

/** The section as the published JSON Schema shows it. Necessary, not sufficient: `parseDrop` holds the rules that need the rest of the file. */
export const dropSchema = z.strictObject({
  objects: z.array(z.string()).optional(),
  fields: z.record(z.string(), z.array(z.string())).optional(),
})

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const builtin = (key: string): boolean => (EXTENSIBLE_OBJECTS as readonly string[]).includes(key)

/** Validates a `drop` section against the file's own `define` and `extend` (a name may not be declared and dropped, D1). Refusals carry their `drop.` path. */
export function parseDrop(
  input: unknown,
  define: Record<string, ObjectDeclaration>,
  extend: ExtendDeclarations = {},
): DropDeclarations {
  if (!isObject(input)) throw new DeclarationError('not_an_object', 'drop is { objects, fields }', 'drop')
  for (const k of Object.keys(input))
    if (k !== 'objects' && k !== 'fields')
      throw new DeclarationError('unknown_property', `"${k}" is not a property of drop`, `drop.${k}`)
  const objects: string[] = []
  if (input.objects !== undefined) {
    if (!Array.isArray(input.objects) || input.objects.some((o) => typeof o !== 'string'))
      throw new DeclarationError('not_an_array', 'drop.objects is a list of object keys', 'drop.objects')
    for (const key of input.objects as string[]) {
      const at = `drop.objects.${key}`
      if (!key.endsWith(KEY_SUFFIX))
        throw new DeclarationError(
          'drop_unknown_object',
          `${key} is not a custom object: only a ${KEY_SUFFIX} object is dropped`,
          at,
        )
      if (define[key] !== undefined)
        throw new DeclarationError('drop_declared', `${key} is declared under define and listed under drop`, at)
      if (!objects.includes(key)) objects.push(key)
    }
  }
  const fields: Record<string, string[]> = {}
  if (input.fields !== undefined) {
    if (!isObject(input.fields))
      throw new DeclarationError('not_an_object', 'drop.fields is a map from object to field names', 'drop.fields')
    for (const [key, names] of Object.entries(input.fields)) {
      const at = `drop.fields.${key}`
      const custom = key.endsWith(KEY_SUFFIX)
      if (!custom && !builtin(key))
        throw new DeclarationError(
          'drop_unknown_object',
          `${key} is neither a custom object nor one of ${EXTENSIBLE_OBJECTS.join(', ')}`,
          at,
        )
      if (!Array.isArray(names) || names.some((n) => typeof n !== 'string'))
        throw new DeclarationError('not_an_array', 'a dropped object lists its field names', at)
      if (custom && objects.includes(key))
        throw new DeclarationError(
          'drop_declared',
          `${key} is dropped whole: its fields are dropped with it, so none is listed`,
          at,
        )
      const out: string[] = []
      for (const name of names as string[]) {
        const fat = `${at}.${name}`
        if (builtin(key) && !name.endsWith(KEY_SUFFIX))
          throw new DeclarationError(
            'drop_not_custom',
            `${key}.${name} is a built-in field: only a ${KEY_SUFFIX} field is dropped`,
            fat,
          )
        const declared = builtin(key)
          ? extend[key as keyof ExtendDeclarations]?.[name] !== undefined
          : define[key]?.fields[name] !== undefined
        if (declared)
          throw new DeclarationError('drop_declared', `${key}.${name} is declared and listed under drop`, fat)
        if (!out.includes(name)) out.push(name)
      }
      fields[key] = out
    }
  }
  return { objects, fields }
}
