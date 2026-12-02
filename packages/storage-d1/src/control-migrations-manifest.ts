// The control-plane migrations this build expects ([[CORE259]] D4): the control database's own compiled set, tracked in its own `d1_migrations`, separate from the CRM
// manifest ([[CORE61]]). "Current" means applied equals this list exactly. The hash is checked against the files by `control-migrations-manifest.test.ts`; genesis is open
// ([[CORE758]], ruling 758.2) and its hash is also pinned by `genesis-pin.test.ts`. Add a new file here in the same change that creates it. Control genesis opens with the Better Auth DDL that
// `pnpm -C packages/auth schema:generate` prints ([[CORE678]] D6).
export const CONTROL_MIGRATIONS: readonly { readonly name: string; readonly sha256: string }[] = [
  { name: '0001_genesis.sql', sha256: '6878f2697c4d35f7bff2cb65a469c217b855c69a7aa5cf99deb15d7440d5eaea' },
]
