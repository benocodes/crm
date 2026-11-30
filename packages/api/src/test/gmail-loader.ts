// Test support: a loader that always answers one parsed configuration, for the suites that build an app over it ([[CHN737]] D5).
import type { GmailConfig, PushConfig } from '../connections/config.js'
import type { GmailLoader, GmailLoad } from '../connections/gmail-loader.js'

export function fixedGmailLoader(parts: { config: GmailConfig | null; push?: PushConfig | null }): GmailLoader {
  const push = parts.push ?? null
  const answer: GmailLoad = {
    source: parts.config ? 'deployment' : 'none',
    config: parts.config,
    problems: [],
    push,
    pushProblems: [],
    pushOn: parts.config !== null && push !== null,
  }
  return { load: async () => answer }
}
