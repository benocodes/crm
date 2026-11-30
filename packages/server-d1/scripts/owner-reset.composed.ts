// Test support ([[OPS735]]): records every secret a command composes Better Auth with. `createAuth` is the reset link's one composition (the test kit's handler uses `createAuthHandler`, so it is not recorded).
// Each entry file of the shared owner-reset suite mocks `@vibase/auth` with `recordingAuth`: the mock must be registered by the entry file, before anything imports the rules.
import type * as Auth from '@vibase/auth'

export const composed: string[] = []

export function recordingAuth(real: typeof Auth): typeof Auth {
  const createAuth: typeof Auth.createAuth = (db, config, opts) => {
    composed.push(config.secret)
    return real.createAuth(db, config, opts)
  }
  return { ...real, createAuth }
}
