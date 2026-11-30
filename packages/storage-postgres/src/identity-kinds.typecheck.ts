// Type-level test ([[CORE726]], [[CORE721]] D11), run by `pnpm -C packages/storage-postgres typecheck`: `@vibase/db`'s `identities.kind` override
// holds the same kinds as the shared row type, which `@vibase/api` pins to `IDENTITY_KINDS`. It lives here because only enterprise code may import
// `@vibase/db`.
import type { Database } from '@vibase/db'
import type { StorageDatabase } from '@vibase/storage'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const equal = <T extends true>(_: T) => {}

equal<Equal<Database['identities']['kind'], StorageDatabase['identities']['kind']>>(true)
export const postgresRow: Database['identities']['kind'] = 'tiktok'
