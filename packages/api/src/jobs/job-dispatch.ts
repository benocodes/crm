// [[CORE930]] stub (red commit): replaced by the implementation.
import type { D1Binding } from '@vibase/storage'
import type { ErasureDefinitions } from '../erasures/classify.js'
import type { BudgetView } from '../webhooks/budget.js'
import type { JobKind } from './job-runner.js'

export interface JobParams {
  kind: JobKind
  job_id: string
  token: string
  seq: number
}
export interface JobInstances {
  create(options: { id: string; params: JobParams }): Promise<unknown>
  get(id: string): Promise<unknown>
}
export const jobInstanceId = (token: string, seq: number) => `job-${token}-${seq}`
export type JobDispatchResult =
  | { outcome: 'idle' | 'held' | 'deferred' | 'backoff' }
  | { outcome: 'no_definitions'; kind: 'erasure'; job_id: string }
  | { outcome: 'started'; kind: JobKind; job_id: string; instance_id: string }
  | { outcome: 'create_failed'; kind: JobKind; job_id: string }
export interface JobDispatchOptions {
  binding: D1Binding
  jobs: JobInstances
  definitions?: ErasureDefinitions
  clock?: () => Date
  newId?: () => string
  budget?: BudgetView
  log?: (line: string) => void
}
export async function dispatchJob(_options: JobDispatchOptions): Promise<JobDispatchResult> {
  throw new Error('not implemented')
}
export async function createInstance(_jobs: JobInstances, _params: JobParams): Promise<void> {
  throw new Error('not implemented')
}
