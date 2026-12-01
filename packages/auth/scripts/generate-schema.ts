// Prints Better Auth's DDL ([[CORE243]] D4): its schema planner run offline against an empty SQLite, in Vibase's names. It writes nothing ([[CORE678]] D6).
// Control genesis (`packages/storage-d1/control-migrations/0001_genesis.sql`) begins with this DDL, then `CONTROL_DEPLOYMENT_DDL`; `src/schema.test.ts` fails when what this prints
// differs from the head of that file, so a library or option change cannot alter the schema unnoticed. A Better Auth DDL change edits that head.
// Genesis is open (758.2): while there are no users a schema change edits `0001_genesis.sql` in place, with no numbered migration; `genesis-pin.test.ts` pins its hash,
// the edit re-pins it and adds a changeset; every instance is reinstalled, never upgraded, across a genesis change. The freeze ([[OPS681]]) returns by user ruling once there are users.
//
//   pnpm -C packages/auth schema:generate
import { generateAuthDdl } from '../src/test/schema-gen.js'

console.log(await generateAuthDdl())
