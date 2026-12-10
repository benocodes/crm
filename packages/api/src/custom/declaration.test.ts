import { describe, expect, it } from 'vitest'
import {
  DeclarationError,
  RESERVED_NAMES,
  parseField,
  parseObjectDeclaration,
  parseObjectDeclarations,
} from './declaration.js'
import { parseExtend } from './extend.js'

// [[CORE315]] D6, D9, D18, D19, P1, P2: a declaration is plain data and a broken one is refused with the rule named (`DeclarationError.rule`, a stable code: the sentence is not asserted).
const field = { kind: 'text' } as const
const ok = (fields: Record<string, unknown> = { name: field }) => ({ label: 'Projects', fields })
const rule = (key: string, input: unknown): string | undefined => {
  try {
    parseObjectDeclaration(key, input)
    return undefined
  } catch (err) {
    if (err instanceof DeclarationError) return err.rule
    throw err
  }
}

describe('the key (D9)', () => {
  it.each([
    ['projects', 'key_suffix'], // no `__c`
    ['projects_c', 'key_suffix'], // one underscore
    ['projects__d', 'key_suffix'],
    ['my__projects__c', 'key_double_underscore'], // a double underscore inside
    ['Projects__c', 'key_shape'], // upper case
    ['1projects__c', 'key_shape'], // starts with a digit
    ['__c', 'key_shape'], // empty before the suffix
    ['project-s__c', 'key_shape'],
    ['projects___c', 'key_shape'], // a trailing underscore before the suffix
    [`${'a'.repeat(41)}__c`, 'key_length'],
  ])('refuses %s with %s', (key, expected) => {
    expect(rule(key, ok())).toBe(expected)
  })
  it('accepts 40 characters before the suffix', () => {
    expect(rule(`${'a'.repeat(40)}__c`, ok())).toBeUndefined()
  })
})

describe('a field name (D9)', () => {
  it.each([
    ['Name', 'field_name_shape'],
    ['9lives', 'field_name_shape'],
    ['trailing_', 'field_name_shape'],
    ['a__b', 'field_name_double_underscore'],
    ['extra__c', 'field_name_double_underscore'],
    ['a'.repeat(41), 'field_name_length'],
  ])('refuses %s with %s', (name, expected) => {
    expect(rule('projects__c', ok({ [name]: field }))).toBe(expected)
  })
  it('accepts 40 characters', () => {
    expect(rule('projects__c', ok({ ['a'.repeat(40)]: field }))).toBeUndefined()
  })
})

describe('the reserved names (D19)', () => {
  it('lists the bookkeeping columns, the list parameters and the CLI flags', () => {
    expect([...RESERVED_NAMES].sort()).toEqual(
      [
        'id',
        'organization_id',
        'created_by',
        'created_at',
        'updated_at',
        'deleted_at',
        'additional_props',
        'after',
        'limit',
        'sort',
        'order',
        'q',
        'tag',
        'tag_id',
        'data',
        'all',
        'refresh',
        'profile',
        'server',
        'output',
        'help',
        'count',
        'sum',
        'avg',
        'min',
        'max',
        'group_by',
        'or',
        'and',
        'not',
        'select',
      ].sort(),
    )
  })
  it.each([
    'id',
    'organization_id',
    'created_by',
    'created_at',
    'updated_at',
    'deleted_at',
    'additional_props',
    'after',
    'limit',
    'sort',
    'order',
    'q',
    'tag',
    'tag_id',
    'data',
    'all',
    'refresh',
    'profile',
    'server',
    'output',
    'help',
    'count',
    'sum',
    'avg',
    'min',
    'max',
    'group_by',
    'or',
    'and',
    'not',
    'select',
  ])('refuses a field named %s', (name) => {
    expect(rule('projects__c', ok({ [name]: field }))).toBe('reserved_name')
  })
  it.each(['count', 'sum', 'avg', 'min', 'max', 'group_by'])(
    '[[CORE615]] D6: the refusal of %s names the field',
    (name) => {
      expect(() => parseObjectDeclaration('projects__c', ok({ [name]: field }))).toThrow(new RegExp(`"${name}"`))
    },
  )
})

describe('the filter grammar names ([[CORE570]] D1)', () => {
  it.each(['or', 'and', 'not', 'select'])('the refusal of %s names the field', (name) => {
    expect(() => parseObjectDeclaration('projects__c', ok({ [name]: field }))).toThrow(new RegExp(`"${name}"`))
  })
  it.each(['selected', 'android', 'notes', 'nothing', 'order_id', 'orange'])(
    'matches exactly: %s still parses',
    (name) => {
      expect(rule('projects__c', ok({ [name]: field }))).toBeUndefined()
    },
  )
})

describe('a field (D18)', () => {
  it('refuses an unknown kind', () => {
    expect(rule('projects__c', ok({ x: { kind: 'money' } }))).toBe('unknown_kind')
    expect(rule('projects__c', ok({ x: {} }))).toBe('unknown_kind')
  })
  it('refuses a default on a timestamp', () => {
    expect(rule('projects__c', ok({ x: { kind: 'timestamp', default: '2026-01-01T00:00:00.000Z' } }))).toBe(
      'default_on_timestamp',
    )
  })
  it('refuses values off an enum, and an enum with none or a repeat', () => {
    expect(rule('projects__c', ok({ x: { kind: 'text', values: ['a'] } }))).toBe('values_not_enum')
    expect(rule('projects__c', ok({ x: { kind: 'enum' } }))).toBe('values_empty')
    expect(rule('projects__c', ok({ x: { kind: 'enum', values: [] } }))).toBe('values_empty')
    expect(rule('projects__c', ok({ x: { kind: 'enum', values: ['a', 'a'] } }))).toBe('values_repeated')
  })
  it('refuses a default that does not fit its kind or its values', () => {
    expect(rule('projects__c', ok({ x: { kind: 'integer', default: 'a' } }))).toBe('default_invalid')
    expect(rule('projects__c', ok({ x: { kind: 'integer', default: 1.5 } }))).toBe('default_invalid')
    expect(rule('projects__c', ok({ x: { kind: 'integer', default: 2 ** 53 } }))).toBe('default_invalid')
    expect(rule('projects__c', ok({ x: { kind: 'boolean', default: 1 } }))).toBe('default_invalid')
    expect(rule('projects__c', ok({ x: { kind: 'text', default: 'a'.repeat(10_001) } }))).toBe('default_invalid')
    expect(rule('projects__c', ok({ x: { kind: 'enum', values: ['a'], default: 'b' } }))).toBe('default_invalid')
  })
  it('accepts a reference to each allowed target, a sibling and itself, and unique on text and integer ([[CORE541]] D21, D22)', () => {
    for (const target of ['companies', 'deals', 'tasks', 'principals', 'projects__c', 'tickets__c'])
      expect(
        parseObjectDeclarations({
          projects__c: ok({ x: { kind: 'reference', target } }),
          tickets__c: ok(),
        }).projects__c!.fields.x,
        target,
      ).toMatchObject({ kind: 'reference', target })
    const parsed = parseObjectDeclaration(
      'projects__c',
      ok({
        a: { kind: 'text', unique: true },
        b: { kind: 'integer', unique: true },
        c: { kind: 'text', unique: false },
      }),
    )
    expect(parsed.fields.a).toMatchObject({ kind: 'text', unique: true })
    expect(parsed.fields.b).toMatchObject({ kind: 'integer', unique: true })
  })
  it('accepts a reference to contacts ([[CORE556]] D21); refuses an unknown table, a missing target and an undeclared custom target', () => {
    const r = (target?: string) => ({ x: { kind: 'reference', ...(target === undefined ? {} : { target }) } })
    expect(parseObjectDeclaration('projects__c', ok(r('contacts'))).fields.x).toMatchObject({
      kind: 'reference',
      target: 'contacts',
    })
    expect(rule('projects__c', ok(r('notes')))).toBe('reference_target_unknown')
    expect(rule('projects__c', ok(r('events')))).toBe('reference_target_unknown')
    expect(rule('projects__c', ok(r()))).toBe('reference_target_missing')
    expect(() => parseObjectDeclarations({ projects__c: ok(r('tickets__c')) })).toThrowError(DeclarationError)
    try {
      parseObjectDeclarations({ projects__c: ok(r('tickets__c')) })
    } catch (err) {
      expect((err as DeclarationError).rule).toBe('reference_target_undeclared')
      expect((err as DeclarationError).path).toBe('projects__c.fields.x')
    }
  })
  it('refuses a target off a reference, and a default, values or unique on one', () => {
    expect(rule('projects__c', ok({ x: { kind: 'text', target: 'companies' } }))).toBe('unknown_property')
    expect(rule('projects__c', ok({ x: { kind: 'reference', target: 'companies', default: 'a' } }))).toBe(
      'default_on_reference',
    )
    expect(rule('projects__c', ok({ x: { kind: 'reference', target: 'companies', values: ['a'] } }))).toBe(
      'values_not_enum',
    )
    expect(rule('projects__c', ok({ x: { kind: 'reference', target: 'companies', unique: true } }))).toBe('unique_kind')
  })
  it.each(['boolean', 'timestamp', 'enum'])('refuses unique on %s', (kind) => {
    expect(rule('projects__c', ok({ x: { kind, ...(kind === 'enum' ? { values: ['a'] } : {}), unique: true } }))).toBe(
      'unique_kind',
    )
  })
  it('refuses a key it does not know and a body that is not an object', () => {
    expect(rule('projects__c', ok({ x: { kind: 'text', colour: 'red' } }))).toBe('unknown_property')
    expect(rule('projects__c', { label: 'P', fields: { x: field }, extra: 1 })).toBe('unknown_property')
    expect(rule('projects__c', null)).toBe('not_an_object')
    expect(rule('projects__c', { label: 'P' })).toBe('fields_missing')
  })
  it('accepts one declaration per kind, with every option', () => {
    const parsed = parseObjectDeclaration('projects__c', {
      label: 'Projects',
      description: 'Client work',
      fields: {
        name: { kind: 'text', label: 'Name', description: 'The title', required: true, default: 'untitled' },
        budget: { kind: 'integer', default: 0 },
        active: { kind: 'boolean', default: false },
        start_date: { kind: 'timestamp', required: false },
        stage: { kind: 'enum', values: ['planned', 'done'], default: 'planned' },
      },
    })
    expect(Object.keys(parsed.fields)).toEqual(['name', 'budget', 'active', 'start_date', 'stage'])
    expect(parsed.fields.stage).toMatchObject({ kind: 'enum', values: ['planned', 'done'], default: 'planned' })
    expect(parsed.fields.name).toMatchObject({ required: true, default: 'untitled' })
  })
})

describe('a map of declarations (P2)', () => {
  it('validates each object and names the object that broke a rule', () => {
    expect(Object.keys(parseObjectDeclarations({ projects__c: ok(), tickets__c: ok() }))).toEqual([
      'projects__c',
      'tickets__c',
    ])
    try {
      parseObjectDeclarations({ projects__c: ok(), tickets: ok() })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(DeclarationError)
      expect((err as DeclarationError).rule).toBe('key_suffix')
      expect((err as DeclarationError).path).toBe('tickets')
    }
  })
  it('refuses a map that is not an object', () => {
    expect(() => parseObjectDeclarations([])).toThrow(DeclarationError)
  })
})

// [[CORE947]] D1, D3: `indexed` is a boolean on any kind, normalised like `unique`, and at most 25 fields per object carry it.
const KINDS: Record<string, Record<string, unknown>> = {
  text: { kind: 'text' },
  integer: { kind: 'integer' },
  boolean: { kind: 'boolean' },
  timestamp: { kind: 'timestamp' },
  enum: { kind: 'enum', values: ['a', 'b'] },
  reference: { kind: 'reference', target: 'companies' },
}
const fieldsOf = (n: number, extra: Record<string, unknown> = { indexed: true }) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, { kind: 'text', ...extra }]))

describe('indexed (CORE947 D1)', () => {
  it.each(Object.keys(KINDS))('is accepted on a %s field and kept when true', (kind) => {
    const d = parseObjectDeclaration('projects__c', ok({ f: { ...KINDS[kind], indexed: true } }))
    expect(d.fields.f).toEqual({ ...KINDS[kind], indexed: true })
  })
  it.each(Object.keys(KINDS))('indexed:false and no key are the same declaration on a %s field', (kind) => {
    const a = parseObjectDeclaration('projects__c', ok({ f: { ...KINDS[kind], indexed: false } }))
    const b = parseObjectDeclaration('projects__c', ok({ f: { ...KINDS[kind] } }))
    expect(a).toEqual(b)
    expect('indexed' in a.fields.f!).toBe(false)
  })
  it('on a unique field it is kept beside unique', () => {
    expect(
      parseObjectDeclaration('projects__c', ok({ f: { kind: 'text', unique: true, indexed: true } })).fields.f,
    ).toEqual({ kind: 'text', unique: true, indexed: true })
  })
  it.each(['yes', 1, null, {}])('refuses a non-boolean %j by the shape rule', (v) => {
    expect(rule('projects__c', ok({ f: { kind: 'text', indexed: v } }))).toBe('invalid_type')
  })
  it('parseField (extend) normalises the same way', () => {
    expect(parseField({ kind: 'text', indexed: false }, 'x')).toEqual({ kind: 'text' })
    expect(parseField({ kind: 'enum', values: ['a'], indexed: true }, 'x')).toEqual({
      kind: 'enum',
      values: ['a'],
      indexed: true,
    })
  })
})

describe('the cap of indexed fields (CORE947 D3)', () => {
  it('25 indexed fields pass and 26 are refused too_many_indexes at the object path', () => {
    expect(rule('projects__c', ok(fieldsOf(25)))).toBeUndefined()
    let err: DeclarationError | undefined
    try {
      parseObjectDeclaration('projects__c', ok(fieldsOf(26)))
    } catch (e) {
      err = e as DeclarationError
    }
    expect(err?.rule).toBe('too_many_indexes')
    expect(err?.path).toBe('projects__c')
  })
  it('25 indexed plus reference and unique fields without the flag pass', () => {
    const fields = {
      ...fieldsOf(25),
      r1: { kind: 'reference', target: 'companies' },
      r2: { kind: 'reference', target: 'deals' },
      u1: { kind: 'text', unique: true },
      u2: { kind: 'integer', unique: true },
      plain: { kind: 'text' },
    }
    expect(rule('projects__c', ok(fields))).toBeUndefined()
  })
  it('a reference or unique field that says indexed counts', () => {
    const fields = { ...fieldsOf(25), r1: { kind: 'reference', target: 'companies', indexed: true } }
    expect(rule('projects__c', ok(fields))).toBe('too_many_indexes')
  })
  it('26 indexed:false fields pass', () => {
    expect(rule('projects__c', ok(fieldsOf(26, { indexed: false })))).toBeUndefined()
  })
  it('extend: 25 pass, 26 are refused at extend.<object>', () => {
    const ext = (n: number) => ({
      contacts: {
        fields: Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}__c`, { kind: 'text', indexed: true }])),
      },
    })
    expect(() => parseExtend(ext(25))).not.toThrow()
    try {
      parseExtend(ext(26))
      expect.unreachable()
    } catch (e) {
      expect((e as DeclarationError).rule).toBe('too_many_indexes')
      expect((e as DeclarationError).path).toBe('extend.contacts')
    }
  })
})
