// Test-only: the populated-upgrade harness ([[CORE135]] D22). Stub: proves nothing yet.
export interface UpgradeOptions {
  readonly database?: 'crm' | 'control'
  readonly through: string
  readonly seed: string
  readonly step: { readonly name: string; readonly sql: string }
  readonly touches: readonly string[]
  readonly backfill?: Record<string, Record<string, (row: Record<string, unknown>) => unknown>>
  readonly allowEmpty?: readonly string[]
}

export interface UpgradeReport {
  readonly foreignKeys: number
  readonly referencing: readonly string[]
  readonly compared: Record<string, number>
}

export class UpgradeProofError extends Error {
  constructor(
    readonly step: string,
    readonly problems: readonly string[],
  ) {
    super(`upgrade proof of ${step}: ${problems.length} problem(s)\n- ${problems.join('\n- ')}`)
    this.name = 'UpgradeProofError'
  }
}

export async function proveUpgrade(_options: UpgradeOptions): Promise<UpgradeReport> {
  return { foreignKeys: 0, referencing: [], compared: {} }
}
