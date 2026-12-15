import { describe, expect, it } from 'vitest'
import { DeclarationError, parseSchemaFile, schemaFileJsonSchema, schemaFileSchema } from '../index.js'

// [[CORE1042]] D1: the `drop` section's rules, by stable rule code, and the published JSON Schema's shape for it.
const file = (drop: unknown, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: 1,
    define: { projects__c: { fields: { name: { kind: 'text' }, budget: { kind: 'integer' } } } },
    extend: { contacts: { fields: { tier__c: { kind: 'text' } } } },
    drop,
    ...over,
  })
const refused = (text: string): DeclarationError => {
  try {
    parseSchemaFile(text)
  } catch (e) {
    if (e instanceof DeclarationError) return e
    throw e
  }
  throw new Error('the file was accepted')
}

describe('a valid drop section', () => {
  it('is kept normalised: objects and fields, both optional, duplicates folded', () => {
    expect(parseSchemaFile(file({ objects: ['old__c', 'old__c'] })).drop).toEqual({ objects: ['old__c'], fields: {} })
    expect(
      parseSchemaFile(file({ fields: { projects__c: ['legacy'], contacts: ['old__c'], other__c: ['x'] } })).drop,
    ).toEqual({ objects: [], fields: { projects__c: ['legacy'], contacts: ['old__c'], other__c: ['x'] } })
    expect(parseSchemaFile(file({})).drop).toEqual({ objects: [], fields: {} })
  })
  it('is absent from the parsed file when the file has no drop key', () => {
    expect(parseSchemaFile(JSON.stringify({ version: 1, define: {} })).drop).toBeUndefined()
  })
  it('lets a name stay in the file after it ran: nothing says the object must be live', () => {
    expect(parseSchemaFile(file({ objects: ['never_existed__c'] })).drop?.objects).toEqual(['never_existed__c'])
  })
})

describe('the rule codes', () => {
  const cases: [string, unknown, string, string][] = [
    ['an object key that is not a __c key', { objects: ['contacts'] }, 'drop_unknown_object', 'drop.objects.contacts'],
    ['a built-in table as a dropped object', { objects: ['messages'] }, 'drop_unknown_object', 'drop.objects.messages'],
    [
      'a fields key that is not a custom object',
      { fields: { messages: ['x'] } },
      'drop_unknown_object',
      'drop.fields.messages',
    ],
    [
      'a fields key that is a closed built-in',
      { fields: { notes: ['x__c'] } },
      'drop_unknown_object',
      'drop.fields.notes',
    ],
    ['an object both declared and dropped', { objects: ['projects__c'] }, 'drop_declared', 'drop.objects.projects__c'],
    [
      'a custom field both declared and dropped',
      { fields: { projects__c: ['budget'] } },
      'drop_declared',
      'drop.fields.projects__c.budget',
    ],
    [
      'an extension field both declared and dropped',
      { fields: { contacts: ['tier__c'] } },
      'drop_declared',
      'drop.fields.contacts.tier__c',
    ],
    [
      'a field of an object that is itself dropped',
      { objects: ['old__c'], fields: { old__c: ['x'] } },
      'drop_declared',
      'drop.fields.old__c',
    ],
    [
      'a built-in field without the __c suffix',
      { fields: { contacts: ['email'] } },
      'drop_not_custom',
      'drop.fields.contacts.email',
    ],
    ['a drop that is not an object', ['old__c'], 'not_an_object', 'drop'],
    ['an unknown key', { tables: [] }, 'unknown_property', 'drop.tables'],
    ['objects that is not a list', { objects: 'old__c' }, 'not_an_array', 'drop.objects'],
    ['a field list holding a non-string', { fields: { projects__c: [1] } }, 'not_an_array', 'drop.fields.projects__c'],
  ]
  it.each(cases)('%s is refused as %s at its path', (_name, drop, rule, path) => {
    const e = refused(file(drop))
    expect([e.rule, e.path]).toEqual([rule, path])
  })
})

describe('the published JSON Schema', () => {
  it('accepts a file with drop and refuses a bad shape', () => {
    const ok = { version: 1, define: {}, drop: { objects: ['old__c'], fields: { contacts: ['tier__c'] } } }
    expect(schemaFileSchema.safeParse(ok).success).toBe(true)
    expect(schemaFileSchema.safeParse({ ...ok, drop: { objects: 'old__c' } }).success).toBe(false)
    expect(schemaFileSchema.safeParse({ ...ok, drop: { fields: { contacts: 'tier__c' } } }).success).toBe(false)
    expect(schemaFileSchema.safeParse({ ...ok, drop: { tables: [] } }).success).toBe(false)
    const s = schemaFileJsonSchema() as any
    expect(Object.keys(s.properties).sort()).toEqual(['$schema', 'define', 'drop', 'extend', 'version'])
    expect(s.required).not.toContain('drop')
    expect(s.properties.drop.additionalProperties).toBe(false)
    expect(Object.keys(s.properties.drop.properties).sort()).toEqual(['fields', 'objects'])
  })
})
