// [[CORE930]] stub (red commit): replaced by the implementation.
import type { D1Binding } from '@vibase/storage'
import type { ErasureDefinitions } from '../erasures/classify.js'
import type { ObjectStore } from '../objects/store.js'
import type { BudgetView } from '../webhooks/budget.js'
import type { JobParams } from './job-dispatch.js'
import type { JobErrorCode, JobKind } from './job-runner.js'

export const JOB_STEP_RESERVE = 3
export const JOB_STEP_MAX_KEYS = 36
export type JobPhase = 'rows' | 'objects'
export interface JobStepRuntime {
  binding: D1Binding
  objects: ObjectStore
  definitions?: ErasureDefinitions
  clock?: () => Date
  newId?: () => string
  budget?: BudgetView
  timeBudgetMs?: number
  chunkSize?: number
  maxKeys?: number
}
export interface JobStepResult {
  outcome: 'more' | 'done' | 'failed' | 'lease_lost'
  phase: JobPhase
  code?: JobErrorCode
}
export const jobStepCost = (_kind: JobKind, _phase: JobPhase, _keys: number): number => {
  throw new Error('not implemented')
}
export async function runJobStep(_rt: JobStepRuntime, _params: JobParams, _phase: JobPhase): Promise<JobStepResult> {
  throw new Error('not implemented')
}
export async function finishJob(_rt: JobStepRuntime, _params: JobParams): Promise<{ outcome: 'done' | 'lease_lost' }> {
  throw new Error('not implemented')
}
