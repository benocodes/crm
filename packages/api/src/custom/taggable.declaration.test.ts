import { describe, expect, it } from 'vitest'
import { DeclarationError, parseObjectDeclaration } from './declaration.js'
import { parseSchemaFile } from './schema-file.js'

// [[CORE915]] D1: `taggable` is an optional boolean on a `define` entry, absent means false; on a field or an `extend` entry it is an unknown key.
const base = { fields: { name: { kind: 'text' } } }
const rule = (fn: () => unknown): string | undefined => {
  try {
    fn()
    return undefined
  } catch (e) {
    if (e instanceof DeclarationError) return e.rule
    throw e
  }
}

describe('taggable on a define entry (D1)', () => {
  it('true parses and survives normalisation', () => {
    expect(parseObjectDeclaration('widgets__c', { ...base, taggable: true })).toEqual({ ...base, taggable: true })
  })
  it('false and absent parse to the same declaration, with no taggable key', () => {
    const absent = parseObjectDeclaration('widgets__c', base)
    expect(parseObjectDeclaration('widgets__c', { ...base, taggable: false })).toEqual(absent)
    expect('taggable' in absent).toBe(false)
  })
  it.each([['yes'], [1], [null], [{}]])('a non-boolean (%j) is refused like a non-boolean unique', (v) => {
    const unique = rule(() => parseObjectDeclaration('widgets__c', { fields: { n: { kind: 'text', unique: v } } }))
    expect(unique).toBe('invalid_type')
    expect(rule(() => parseObjectDeclaration('widgets__c', { ...base, taggable: v }))).toBe(unique)
  })
  it('on a field it is an unknown key', () => {
    expect(rule(() => parseObjectDeclaration('widgets__c', { fields: { n: { kind: 'text', taggable: true } } }))).toBe(
      'unknown_property',
    )
  })
  it('on an extend entry the file is refused as an unknown key', () => {
    const file = (extend: unknown) => JSON.stringify({ version: 1, define: {}, extend })
    expect(rule(() => parseSchemaFile(file({ contacts: { taggable: true, fields: {} } })))).toBe('unknown_property')
  })
  it('a file whose define entry says taggable loads it into the declaration', () => {
    const f = parseSchemaFile(JSON.stringify({ version: 1, define: { widgets__c: { ...base, taggable: true } } }))
    expect(f.objects.widgets__c).toEqual({ ...base, taggable: true })
  })
})
