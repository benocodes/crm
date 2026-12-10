import { createVibaseRegistry } from '@vibase/api'
import { describe, expect, it } from 'vitest'
import { endpointTypesOf } from '../../api/src/associations/definition.js'
import { readSchemaFile } from './schema-file-module.js'

// [[CORE915]] D2, group 2: the registry the Worker composes from the attached schema file derives the tag endpoint's neighbours from the file's `taggable` flags, not from a constant.
const FIVE = ['companies', 'contacts', 'deals', 'notes', 'tasks']
const file = (define: Record<string, unknown>) => JSON.stringify({ version: 1, define })
const entry = (taggable?: boolean) => ({
  fields: { name: { kind: 'text' } },
  ...(taggable === undefined ? {} : { taggable }),
})
/** The tag's neighbours in the registry the composition builds from this file text. */
const neighboursFrom = (text: string): string[] => {
  const attached = readSchemaFile(text)
  expect(attached.error).toBeUndefined()
  const registry = createVibaseRegistry({ definitions: attached.definitions })
  return [...(endpointTypesOf(registry.resources()).get('tags')!.neighbours ?? [])].sort()
}

describe('the tag endpoint of the registry built from the schema file (D2)', () => {
  it('one taggable and one non-taggable object: the five built-ins plus the taggable key', () => {
    expect(neighboursFrom(file({ widgets__c: entry(true), gadgets__c: entry(false) }))).toEqual(
      [...FIVE, 'widgets__c'].sort(),
    )
    expect(neighboursFrom(file({ widgets__c: entry(true), gadgets__c: entry() }))).toEqual(
      [...FIVE, 'widgets__c'].sort(),
    )
  })
  it('no taggable object, or no file objects at all: exactly the five', () => {
    expect(neighboursFrom(file({ widgets__c: entry(false), gadgets__c: entry() }))).toEqual(FIVE)
    expect(neighboursFrom(file({}))).toEqual(FIVE)
    expect([...(endpointTypesOf(createVibaseRegistry().resources()).get('tags')!.neighbours ?? [])].sort()).toEqual(
      FIVE,
    )
  })
})
