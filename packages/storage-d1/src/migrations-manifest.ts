// The core D1 migrations this build expects ([[CORE61]] D2): wrangler records each applied file by name in `d1_migrations`,
// and the Worker compares names only. The hash is checked against the files by `migrations-manifest.test.ts` (D5). Genesis is
// frozen (ruling 135.31, held by `genesis-freeze.test.ts`): a schema change is the next numbered file, `0002_*` onwards, added here in
// the same change that creates it.
export const MIGRATIONS: readonly { readonly name: string; readonly sha256: string }[] = [
  { name: '0001_genesis.sql', sha256: '9e398125015c23f40bb939e2a1e83a5e5bb21aee3017aba27f836e3597f3819d' },
  { name: '0002_logged_interactions.sql', sha256: 'bade735efda64a132a81151b9c2085ee33518019adf0fc0dd89a78129ba07221' },
  { name: '0003_do_not_contact.sql', sha256: '2f5aa5300d8681c96e3d3c12ec9da236411643b8141ccabf97d0ecdb95976103' },
  { name: '0004_purge_schema.sql', sha256: 'd93305d47a41a6b05801e4f90d66b4cd4cb5ce07b90eb1353613e2a601429e2e' },
  { name: '0005_erasure_schema.sql', sha256: '018836709acdce37aea7ba28c65ebb3d8eb98c09ff41ee16279d92f6a0191a9d' },
  { name: '0006_job_back_off.sql', sha256: '80d83f0421a930643046c685ab13ca554c68297847889a3af722911b22dcdef0' },
  { name: '0007_calendar_events.sql', sha256: '1f6c65aca23946d6b7f8a856a2be75441af5d57c2a4cfcb60311b9e10761bf7f' },
]
