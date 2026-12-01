import { describe, expect, it } from 'vitest'
import type { createApp } from '../rest/app.js'
import type { GmailLoader } from './gmail-loader.js'
import type { CredentialStore } from './credential-store.js'

// [[CHN737]] charter group 5 (D5): `createApp` takes the loader and nothing that could bypass it. Checked by `tsc`: each directive below turns into an
// "unused @ts-expect-error" error if its key returns to the options.
function neverRun(
  make: typeof createApp,
  storage: Parameters<typeof createApp>[0]['storage'],
  loader: GmailLoader,
  credentials: CredentialStore,
) {
  const session = { mode: 'state-only' as const }
  make({ storage, gmail: { load: loader.load, session, credentials } })
  // @ts-expect-error: a Gmail surface needs the credential store ([[CORE762]] P3)
  make({ storage, gmail: { load: loader.load, session } })
  make({
    storage,
    gmail: {
      load: loader.load,
      session,
      credentials,
      // @ts-expect-error: the configuration comes from the loader
      config: null,
    },
  })
  make({
    storage,
    gmail: {
      load: loader.load,
      session,
      credentials,
      // @ts-expect-error: the problems come from the loader, which also logs them
      problems: [],
    },
  })
  make({
    storage,
    gmail: {
      load: loader.load,
      session,
      credentials,
      // @ts-expect-error: push comes from the loader
      push: null,
    },
  })
  make({
    storage,
    gmail: {
      load: loader.load,
      session,
      credentials,
      // @ts-expect-error: the push problems come from the loader
      pushProblems: [],
    },
  })
}

describe('createApp takes the Gmail loader only', () => {
  it('is checked by the typecheck', () => {
    expect(neverRun).toBeTypeOf('function')
  })
})
