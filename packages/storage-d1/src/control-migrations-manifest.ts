// The control-plane migrations this build expects ([[CORE259]] D4): the control database's own compiled set, tracked in its own `d1_migrations`, separate from the CRM
// manifest ([[CORE61]]). "Current" means applied equals this list exactly. The hash is checked against the files by `control-migrations-manifest.test.ts`. Genesis is
// frozen (ruling 135.31, held by `genesis-freeze.test.ts`): a schema change, a Better Auth DDL change included, is the next numbered file (`0002_*` onwards), added here
// in the same change that creates it. Control genesis opens with the Better Auth DDL that `pnpm -C packages/auth schema:generate` printed ([[CORE678]] D6).
export const CONTROL_MIGRATIONS: readonly { readonly name: string; readonly sha256: string }[] = [
  { name: '0001_genesis.sql', sha256: '51facb449efa0de689e9730b9c1ddfcd6765829338e4fd8a8b7ba21e150ebb89' },
  { name: '0002_webhook_conditions.sql', sha256: 'f46acb2b56dce1c46ec20476f4746d3e4a2d7ada909774a66f1d27755cec4e3d' },
]
