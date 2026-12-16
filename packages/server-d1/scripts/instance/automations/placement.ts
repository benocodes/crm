// Where each automation runs ([[DX1059]] D7): a placement turns the folder's automations into a list of Workers, each with its name, the binding the instance reaches it by and the automations it hosts.
// Today the list has one Worker, `vb-automations-<env>` behind `AUTOMATIONS`, hosting every automation; the reconciler goes Worker by Worker over whatever list it is given.
import { BINDING, sharedWorkerName } from './build-shared.js'

export interface WorkerPlacement {
  /** The Worker's name on the account. */
  worker: string
  /** The service binding the instance Worker reaches it by. */
  binding: string
  /** The automations it hosts, by name. */
  names: string[]
}

export type Place = (o: { env: string; names: readonly string[] }) => WorkerPlacement[]

/** The production placement: one Worker for every automation. */
export const placeAutomations: Place = ({ env, names }) => [
  { worker: sharedWorkerName(env), binding: BINDING, names: [...names] },
]

/** The placement a run uses: the injected one in a test, else the production one. */
export const placementOf = (deps: { place?: Place }): Place => deps.place ?? placeAutomations
