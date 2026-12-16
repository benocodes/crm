// [[DX995]] group 2: every refusal of the reader is a preflight refusal through `automations deploy`, real and dry run: exit 2, the message names the
// file and the cause, and nothing is written to Vibase or Cloudflare.
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { cleanupFolders, withRealPorts, VALID } from './real-kit.js'
import { isWrite, makeAutomations } from './test-kit.js'

afterEach(cleanup)
afterAll(cleanupFolders)

const HEAD = `import { Automation, defineAutomation } from '@vibase/automation'\n`
const DECLARE = `const automation = defineAutomation({ on: ['contact.created'], scopes: ['contacts:read', 'events:read'] })\nexport default automation\n`

const CASES: { name: string; file: string; says: RegExp[] }[] = [
  { name: 'no default export', file: `export const a = 1\n`, says: [/no default export/] },
  {
    name: 'a default export that is not a declaration',
    file: `export default { on: ['contact.created'], scopes: [] }\n`,
    says: [/not a defineAutomation declaration/, /vibase\.automation/],
  },
  {
    name: 'an unknown declaration version',
    file: `export default { kind: 'vibase.automation', version: 7, on: ['contact.created'], scopes: [] }\n`,
    says: [/version 7/, /install @vibase\/automation@\d+\.\d+\.\d+/],
  },
  {
    name: 'no class that reaches WorkflowEntrypoint',
    file: `${HEAD}${DECLARE}export class Plain {}\n`,
    says: [/exports no class that extends Automation/],
  },
  {
    name: 'two classes that reach WorkflowEntrypoint',
    file: `${HEAD}${DECLARE}export class One extends Automation<typeof automation> {}\nexport class Two extends Automation<typeof automation> {}\n`,
    says: [/several classes/, /One, Two/],
  },
  {
    name: 'an unknown cloudflare module',
    file: `${HEAD}import { send } from 'cloudflare:email'\n${DECLARE}export class A extends Automation<typeof automation> { go() { return send } }\n`,
    says: [/cloudflare:email/, /does not know/],
  },
  {
    name: 'an unknown name from a known cloudflare module',
    file: `${HEAD}import { Nope } from 'cloudflare:workers'\n${DECLARE}export class A extends Automation<typeof automation> { go() { return Nope } }\n`,
    says: [/Nope/, /does not know/],
  },
  {
    name: 'a top-level throw',
    file: `${HEAD}throw new Error('boom at load')\n${DECLARE}export class A extends Automation<typeof automation> {}\n`,
    says: [/throws when it is loaded: boom at load/],
  },
  // [[DX1035]] D9: where and becomes are read beside on and scopes; a hand-written default export may hold anything.
  ...(['where', 'becomes'] as const).flatMap((key) =>
    [
      ['a string', `'eq.1'`],
      ['null', 'null'],
      ['a list', `['eq.1']`],
      ['a field whose value is a bare string', `{ amount_minor: 'eq.1' }`],
      ['a field whose list holds a number', `{ amount_minor: [1] }`],
    ].map(([what, value]) => ({
      name: `${key} that is ${what}`,
      file: `export default { kind: 'vibase.automation', version: 1, on: ['deal.created'], scopes: ['events:read'], ${key}: ${value} }\n`,
      says: [new RegExp(`its declaration's ${key} must be an object of string lists`)],
    })),
  ),
  { name: 'a file that does not bundle', file: `export default (\n`, says: [/it does not bundle/] },
]

describe.each(['--yes', '--dry-run'])('an unreadable automation file, with %s', (flag) => {
  it.each(CASES)('$name: exit 2, names the file and the cause, writes nothing', async ({ file, says }) => {
    const w = makeAutomations([])
    withRealPorts(w, { 'bad.ts': file, 'fine.ts': VALID })
    expect(await runAutomations(['deploy', flag], w.deps)).toBe(2)
    expect(w.err()).toContain('automations/bad.ts')
    for (const re of says) expect(w.err()).toMatch(re)
    expect(w.calls.filter(isWrite)).toEqual([])
    expect(w.automationFiles()).toEqual([])
  })
})

describe('a broken other file', () => {
  it('is not skipped by naming another file: deploy takes no name, so nothing is read (DX1052 D6)', async () => {
    const w = makeAutomations([])
    withRealPorts(w, { 'bad.ts': `export default (\n`, 'fine.ts': VALID })
    expect(await runAutomations(['deploy', 'fine', '--dry-run'], w.deps)).toBe(2)
    expect(w.err()).toMatch(/takes no name/)
    expect(w.err()).not.toContain('does not bundle')
    expect(w.calls).toEqual([])
  })

  it('does not block remove either', async () => {
    const w = makeAutomations([])
    withRealPorts(w, { 'bad.ts': `export default (\n` })
    // Nothing is deployed: remove refuses on the missing entry, not on the unreadable file.
    expect(await runAutomations(['remove', 'fine', '--dry-run'], w.deps)).toBe(2)
    expect(w.err()).not.toContain('does not bundle')
  })
})
