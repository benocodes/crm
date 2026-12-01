import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CONTROL_MIGRATIONS } from './control-migrations-manifest.js'
import { MIGRATIONS } from './migrations-manifest.js'
import { CONTROL_MIGRATIONS_DIR, MIGRATIONS_DIR } from './test/index.js'

// Genesis is open ([[CORE758]], ruling 758.2): while there are no users a schema change edits `0001_genesis.sql` in place, with no numbered
// migration. These literals are deliberately separate from the manifests: editing a genesis file and its manifest hash together passes the
// manifest test, but not this one, so every genesis edit is visible. wrangler records applied migrations by name, so an edited genesis never
// re-runs on an instance that has it, which would silently keep the old schema. An edit therefore re-pins its hash here in the same commit and
// adds a changeset saying that existing installs must be reinstalled. The freeze ([[OPS681]]) returns by user ruling once there are users.
const PINNED_CRM_GENESIS_SHA256 = '17b2089d8976fc5e2558f7c1ed66ac78f2be4c7d64ffadf072f7aa0202a2801b'
const PINNED_CONTROL_GENESIS_SHA256 = 'c79bd49f27272c58f7dfcff0f99586370fca4881fca8458b14a670183bc32bc9'

const NAME = '0001_genesis.sql'

/** Why a genesis file is not the pinned one; empty means it is. */
function pinnedGenesisProblems(
  manifest: readonly { readonly name: string }[],
  dir: string,
  pinnedSha256: string,
): string[] {
  const problems: string[] = []
  if (manifest[0]?.name !== NAME) problems.push(`${NAME} is not the first manifest entry (found ${manifest[0]?.name})`)
  const actual = createHash('sha256')
    .update(readFileSync(join(dir, NAME)))
    .digest('hex')
  if (actual !== pinnedSha256)
    problems.push(
      `${NAME} in ${dir} changed: genesis is open (758.2), so edit it in place, but re-pin its hash in genesis-pin.test.ts in the same commit and add a changeset saying existing installs must be reinstalled, not upgraded`,
    )
  return problems
}

describe('genesis is open and its hash is pinned (CORE758 D4)', () => {
  it('the CRM genesis is byte-for-byte the pinned file and the first manifest entry', () => {
    expect(pinnedGenesisProblems(MIGRATIONS, MIGRATIONS_DIR, PINNED_CRM_GENESIS_SHA256)).toEqual([])
  })
  it('the control genesis is byte-for-byte the pinned file and the first manifest entry', () => {
    expect(pinnedGenesisProblems(CONTROL_MIGRATIONS, CONTROL_MIGRATIONS_DIR, PINNED_CONTROL_GENESIS_SHA256)).toEqual([])
  })
})
