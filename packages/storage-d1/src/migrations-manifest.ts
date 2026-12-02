// The core D1 migrations this build expects ([[CORE61]] D2): wrangler records each applied file by name in `d1_migrations`,
// and the Worker compares names only. The hash is checked against the files by `migrations-manifest.test.ts` (D5); genesis is
// open ([[CORE758]], ruling 758.2) and its hash is also pinned by `genesis-pin.test.ts`. Add a new file here in the same change that creates it.
export const MIGRATIONS: readonly { readonly name: string; readonly sha256: string }[] = [
  { name: '0001_genesis.sql', sha256: 'd5156288c016013de36fbc378eb37cc0bbff6a8e5a5296527e54b150fbe8206a' },
]
