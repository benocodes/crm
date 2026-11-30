// Type-level tests ([[CORE726]], [[CORE721]] D10, D11), run by `pnpm -C packages/api typecheck`: the storage row type and `@vibase/db` take every
// identity kind, while capture, the channel port, form mapping and the channel test kit keep the narrow address type and refuse a profile kind.
import type { Database as PostgresDatabase } from '@vibase/db'
import type { StorageDatabase } from '@vibase/storage'
import type { AddressKind, ChannelFacts } from '../channels/port.js'
import type { FormSubmitter } from '../forms/map-submission.js'
import type { CaptureParticipant } from '../messaging/capture.js'
import type { FakeMessageScript } from '../test/channels.js'
import type { IdentityKind } from './normalize.js'
import { ensureOwnProgram, type ResolveEntry } from './resolve.js'
import type { PreparedEnv } from '../storage/definition.js'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const equal = <T extends true>(_: T) => {}

// the wide side: the row types follow the one `IDENTITY_KINDS` list, both ways
equal<Equal<StorageDatabase['identities']['kind'], IdentityKind>>(true)
equal<Equal<PostgresDatabase['identities']['kind'], IdentityKind>>(true)
export const row: StorageDatabase['identities']['kind'] = 'linkedin'
export const postgresRow: PostgresDatabase['identities']['kind'] = 'tiktok'
export const resolveEntry: ResolveEntry = { kind: 'github', value: 'octocat' }

// the narrow side
equal<Equal<AddressKind, 'email' | 'phone'>>(true)
export const address: AddressKind = 'phone'
// @ts-expect-error a profile kind is not an address type
export const profileAddress: AddressKind = 'linkedin'

export const participant: CaptureParticipant = { kind: 'email', value: 'a@example.test', role: 'from' }
// @ts-expect-error capture takes no profile kind
export const profileParticipant: CaptureParticipant = { kind: 'x', value: 'ori', role: 'from' }

export const portParticipant: ChannelFacts['participants'][number] = {
  kind: 'phone',
  value: '+14155550100',
  role: 'to',
}
// @ts-expect-error the channel port takes no profile kind
export const profilePortParticipant: ChannelFacts['participants'][number] = { kind: 'github', value: 'o', role: 'to' }

export const submitter: FormSubmitter = { kind: 'email', value: 'a@example.test' }
// @ts-expect-error form mapping takes no profile kind
export const profileSubmitter: FormSubmitter = { kind: 'instagram', value: 'nasa' }

type Scripted = NonNullable<FakeMessageScript['participants']>[number]
export const scripted: Scripted = { kind: 'email', value: 'a@example.test', role: 'from' }
// @ts-expect-error the channel test kit takes no profile kind
export const profileScripted: Scripted = { kind: 'facebook', value: 'john.smith', role: 'from' }

export const ownAddress = (env: PreparedEnv) => ensureOwnProgram(env, { kind: 'email', value: 'me@example.test' })
// @ts-expect-error an own address is never a profile (D9)
export const ownProfile = (env: PreparedEnv) => ensureOwnProgram(env, { kind: 'tiktok', value: 'me' })
