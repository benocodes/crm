import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CONTROL_MIGRATIONS } from './control-migrations-manifest.js'
import { MIGRATIONS } from './migrations-manifest.js'
import { CONTROL_MIGRATIONS_DIR, MIGRATIONS_DIR } from './test/index.js'

// Both genesis files are frozen (user ruling 135.31, [[CORE135]] D19). wrangler records applied migrations by name, so a changed genesis never
// runs again on an instance that has it, which would silently keep the old schema. These literals are deliberately separate from the manifests:
// changing a genesis file and its manifest hash together passes the manifest test, but not this one. A schema change is the next numbered
// migration (`0002_*` onwards); a Better Auth DDL change is a control migration. Only a user ruling that opens genesis again changes a literal.
const FROZEN_CRM_GENESIS_SHA256 = '9e398125015c23f40bb939e2a1e83a5e5bb21aee3017aba27f836e3597f3819d'
const FROZEN_CONTROL_GENESIS_SHA256 = '51facb449efa0de689e9730b9c1ddfcd6765829338e4fd8a8b7ba21e150ebb89'

const NAME = '0001_genesis.sql'

/** How a genesis file or its place in the manifest differs from the frozen one; empty means it does not. */
function frozenGenesisProblems(
  manifest: readonly { readonly name: string }[],
  dir: string,
  frozenSha256: string,
): string[] {
  const problems: string[] = []
  if (manifest[0]?.name !== NAME) problems.push(`${NAME} is not the first manifest entry (found ${manifest[0]?.name})`)
  const actual = createHash('sha256')
    .update(readFileSync(join(dir, NAME)))
    .digest('hex')
  if (actual !== frozenSha256)
    problems.push(
      `${NAME} in ${dir} changed: genesis is frozen (135.31). Restore it and add the next numbered migration (0002_*) to the manifest instead`,
    )
  return problems
}

describe('both genesis files are frozen (CORE135 D19)', () => {
  it('the CRM genesis is byte-for-byte the frozen file and the first manifest entry', () => {
    expect(frozenGenesisProblems(MIGRATIONS, MIGRATIONS_DIR, FROZEN_CRM_GENESIS_SHA256)).toEqual([])
  })
  it('the control genesis is byte-for-byte the frozen file and the first manifest entry', () => {
    expect(frozenGenesisProblems(CONTROL_MIGRATIONS, CONTROL_MIGRATIONS_DIR, FROZEN_CONTROL_GENESIS_SHA256)).toEqual([])
  })
})
