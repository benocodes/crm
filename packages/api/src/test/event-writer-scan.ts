// Test-only. [[DX990]] D2: reads, from source text, every event type the writers of `packages/api/src` can emit. A text scan with a small tokenizer
// (strings, templates, comments, brackets), not a type check: the forms a writer may use are the ones below, and anything else is refused.
//   'deal.stage_changed'            a literal
//   `${def.eventName}.updated`      a definition's own name: which resource types reach the site is listed by the caller
//   a ? <form> : <form>             either
//   name                            a `const` of the same function holding a form
//   TABLE[key] / TABLE.key          a constant table of literals declared `as const` in the same file

export interface Source {
  path: string
  text: string
}
export interface ScanRules {
  /** Resource type -> the actions it has. */
  catalog: ReadonlyMap<string, readonly string[]>
  /** Resource types the feed never shows: their writers are not catalogued. */
  invisible: ReadonlySet<string>
  /** `file receiver` -> the resource types a `${receiver.eventName}.x` template is run with, or `generated`. */
  reaches: Readonly<Record<string, readonly string[] | 'generated'>>
}
export interface WriterScan {
  /** One line per writer the catalog does not cover, or whose type cannot be read. */
  problems: string[]
  /** The number of writer calls found. */
  writers: number
  /** Every `resource.action` read from a writer or a receipt (not the invisible ones, not `generated` sites). */
  emitted: string[]
  /** The resource type of each writer left out because the feed never shows it. */
  hidden: string[]
  /** The template sites of `reaches` that were seen. */
  reached: string[]
}

type Form = { type: string } | { receiver: string; action: string }

const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}' }

/** The index after the string, template or comment that starts at `i`, or `i` when none does. */
function skip(text: string, i: number): number {
  const c = text[i]
  if (c === '/' && text[i + 1] === '/') {
    const end = text.indexOf('\n', i)
    return end === -1 ? text.length : end
  }
  if (c === '/' && text[i + 1] === '*') {
    const end = text.indexOf('*/', i + 2)
    return end === -1 ? text.length : end + 2
  }
  if (c !== "'" && c !== '"' && c !== '`') return i
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === '\\') j++
    else if (text[j] === c) return j + 1
    else if (c === '`' && text[j] === '$' && text[j + 1] === '{') j = closing(text, j + 1)
  }
  return text.length
}

/** The index of the bracket that closes the one at `i`. */
function closing(text: string, i: number): number {
  const close = OPEN[text[i]!]!
  for (let j = i + 1; j < text.length; j++) {
    const after = skip(text, j)
    if (after !== j) j = after - 1
    else if (text[j]! in OPEN) j = closing(text, j)
    else if (text[j] === close) return j
  }
  return text.length
}

/** The positions of `c` outside every bracket, string and comment. */
function topLevel(text: string, c: string): number[] {
  const found: number[] = []
  for (let i = 0; i < text.length; i++) {
    const after = skip(text, i)
    if (after !== i) i = after - 1
    else if (text[i]! in OPEN) i = closing(text, i)
    else if (text[i] === c) found.push(i)
  }
  return found
}

const stripComments = (text: string) => {
  let out = ''
  for (let i = 0; i < text.length; ) {
    const after = skip(text, i)
    if (after === i) out += text[i++]
    else {
      if (text[i] !== '/') out += text.slice(i, after)
      i = after
    }
  }
  return out
}

/** The properties of an object literal's inside: name -> value text (a shorthand's value is its name). */
function properties(inside: string): Map<string, string> {
  const cuts = [-1, ...topLevel(inside, ','), inside.length]
  const out = new Map<string, string>()
  for (let i = 0; i < cuts.length - 1; i++) {
    const part = stripComments(inside.slice(cuts[i]! + 1, cuts[i + 1])).trim()
    const m = /^([A-Za-z_]\w*)\s*(?::\s*([\s\S]*))?$/.exec(part)
    if (m) out.set(m[1]!, (m[2] ?? m[1]!).trim())
  }
  return out
}

/** The expression that starts at `from`: up to the end of the line, joined with the lines of a wrapped ternary or assignment. */
function expressionAt(text: string, from: number): string {
  for (let i = from; i < text.length; i++) {
    const after = skip(text, i)
    if (after !== i) i = after - 1
    else if (text[i]! in OPEN) i = closing(text, i)
    else if (text[i] === ';') return text.slice(from, i)
    else if (text[i] === '\n') {
      const so = text.slice(from, i).trim()
      const next = text.slice(i).trimStart()
      if (so !== '' && !/[=?:]$/.test(so) && !/^[?:]/.test(next)) return so
    }
  }
  return text.slice(from)
}

/** Where the top-level declaration that holds `at` begins: a `const` before it belongs to another function. */
function declarationStart(text: string, at: number): number {
  let start = 0
  for (const m of text.slice(0, at).matchAll(/^(?:export )?(?:(?:async )?function |const \w+ = [^\n]*(?:=>|\($))/gm))
    start = m.index
  return start
}

function formsOf(file: string, at: number, raw: string, depth = 0): Form[] | null {
  const e = stripComments(raw).trim()
  if (depth > 4) return null
  const literal = /^'([a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)'$/.exec(e)
  if (literal) return [{ type: literal[1]! }]
  const template = /^`\$\{([A-Za-z_][\w.]*)\.eventName\}\.([a-z][a-z0-9_]*)`$/.exec(e)
  if (template) return [{ receiver: template[1]!, action: template[2]! }]
  const question = topLevel(e, '?').find((i) => e[i + 1] !== '.' && e[i + 1] !== '?' && e[i - 1] !== '?')
  if (question !== undefined) {
    const colon = topLevel(e, ':').find((i) => i > question)
    if (colon === undefined) return null
    const a = formsOf(file, at, e.slice(question + 1, colon), depth + 1)
    const b = formsOf(file, at, e.slice(colon + 1), depth + 1)
    return a && b ? [...a, ...b] : null
  }
  const entry = /^([A-Za-z_]\w*)(?:\[[^\]]+\]|\.\w+)$/.exec(e)
  if (entry) {
    const table = new RegExp(`\\bconst ${entry[1]}\\s*=\\s*\\{`).exec(file)
    if (!table) return null
    const open = table.index + table[0].length - 1
    const close = closing(file, open)
    if (!/^\s*as const/.test(file.slice(close + 1))) return null
    const values = [...properties(file.slice(open + 1, close)).values()]
    const forms = values.map((v) => formsOf(file, at, v, depth + 1))
    return values.length > 0 && forms.every((f) => f !== null) ? forms.flatMap((f) => f!) : null
  }
  if (/^[A-Za-z_]\w*$/.test(e)) {
    const from = declarationStart(file, at)
    const found = [...file.slice(from, at).matchAll(new RegExp(`\\bconst ${e}\\s*=(?!=)`, 'g'))].at(-1)
    if (!found) return null
    return formsOf(file, at, expressionAt(file, from + found.index + found[0].length), depth + 1)
  }
  return null
}

export function scanWriters(sources: readonly Source[], rules: ScanRules): WriterScan {
  const out: WriterScan = { problems: [], writers: 0, emitted: [], hidden: [], reached: [] }
  const reached = new Set<string>()
  const check = (where: string, type: string) => {
    const [resource, action] = type.split('.') as [string, string]
    if (rules.invisible.has(resource)) return
    out.emitted.push(type)
    if (!rules.catalog.get(resource)?.includes(action))
      out.problems.push(`${where} writes ${type}, which the catalog lacks`)
  }
  for (const { path, text } of sources) {
    // `outbox.ts` defines the two statements; it writes whatever it is given.
    if (path === 'outbox.ts') continue
    if (/import\s*\{[^}]*\bevent(?:Set)?Statement\s+as\b/.test(text))
      out.problems.push(`${path} imports an event statement under another name, which the scan cannot follow`)
    const line = (i: number) => text.slice(0, i).split('\n').length
    const calls: Array<[number, number]> = []
    for (const m of text.matchAll(/\bevent(?:Set)?Statement\(/g)) {
      const lineStart = text.lastIndexOf('\n', m.index) + 1
      if (/^\s*(?:\/\/|\*|\/\*)/.test(text.slice(lineStart))) continue
      const open = m.index + m[0].length - 1
      const close = closing(text, open)
      const where = `${path}:${line(m.index)}`
      calls.push([m.index, close])
      out.writers++
      const args = text.slice(open + 1, close)
      const comma = topLevel(args, ',')[0]
      const second = comma === undefined ? '' : args.slice(comma + 1).trim()
      if (!second.startsWith('{')) {
        out.problems.push(`${where} writes a type the scan cannot read: the argument is not an object literal`)
        continue
      }
      const props = properties(second.slice(1, closing(second, 0)))
      const resourceLiteral = /^'(\w+)'$/.exec(props.get('resourceType') ?? '')?.[1]
      if (resourceLiteral && rules.invisible.has(resourceLiteral)) {
        out.hidden.push(resourceLiteral)
        continue
      }
      const type = props.get('type') ?? ''
      const forms = formsOf(text, m.index, type)
      if (!forms) {
        out.problems.push(`${where} writes a type the scan cannot read: ${type}`)
        continue
      }
      for (const f of forms) {
        if ('type' in f) {
          check(where, f.type)
          continue
        }
        const site = `${path} ${f.receiver}`
        const resources = rules.reaches[site]
        if (resources === undefined) {
          out.problems.push(
            `${where} writes \`\${${f.receiver}.eventName}.${f.action}\`: list in REACHES the resource types "${site}" runs with`,
          )
          continue
        }
        reached.add(site)
        if (resources !== 'generated') for (const r of resources) check(where, `${r}.${f.action}`)
      }
    }
    // The receipts written out as literals (a unit's `events` list) must name catalogued types too.
    for (const m of text.matchAll(/\btype:\s*'([a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)',\s*resourceType\b/g))
      if (!calls.some(([a, b]) => m.index > a && m.index < b)) check(`${path}:${line(m.index)}`, m[1]!)
  }
  out.reached = [...reached]
  return out
}
