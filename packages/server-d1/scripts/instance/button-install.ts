// `vibase-server button-install` ([[OPS241]]): the Deploy to Cloudflare button's installer. STUB of the red commit.
import type { InstanceDeps, InstanceSettings } from './types.js'

export interface ButtonArgs {
  config: string
  dryRun: boolean
}
export type InstallMode = 'first install' | 'resume'
export interface Preflight {
  record: InstanceSettings
  mode: InstallMode
}

export function parseButtonArgs(_argv: string[]): ButtonArgs {
  throw new Error('not built')
}
export async function preflight(_args: ButtonArgs, _deps: InstanceDeps): Promise<Preflight> {
  throw new Error('not built')
}
export function planLines(_p: Preflight, _dryRun: boolean): string[] {
  throw new Error('not built')
}
export async function runButtonInstall(_argv: string[], _deps: InstanceDeps): Promise<number> {
  throw new Error('not built')
}
