// The one source of the Gmail configuration ([[CHN737]] D4, D5). Stub.
import type { GmailConfig, PushConfig } from './config.js'

export interface GmailLoad {
  source: 'deployment' | 'database' | 'none'
  config: GmailConfig | null
  problems: readonly string[]
  push: PushConfig | null
  pushProblems: readonly string[]
  pushOn: boolean
}

export interface GmailLoader {
  load(): Promise<GmailLoad>
}

export function deploymentGmailLoader(
  _env: Record<string, string | undefined>,
  _options: { syncBound: boolean },
): GmailLoader {
  return {
    load: async () => ({
      source: 'none',
      config: null,
      problems: [],
      push: null,
      pushProblems: [],
      pushOn: false,
    }),
  }
}
