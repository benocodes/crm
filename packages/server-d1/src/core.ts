import type { ConnectorDeclaration } from '@vibase/connector'
import type { D1WorkerEnv, ExecutionContextLike, ScheduledControllerLike } from './compose.js'
import { earlyAnswer } from './early.js'
import { setInstalledConnectors } from './installed-connectors.js'
// The attached schema file ([[CORE543]] P7), for the light check of the custom scopes only; `instance.ts` parses it with the validator.
import { schemaFileText } from './schema-file-text.js'

// The Workflow class named by the `GMAIL_SYNC` binding in wrangler.jsonc ([[CHN5]] D34) must be a named export of the Worker entry. Its module loads the composition only when a run starts.
export { GmailSyncWorkflow } from './gmail-sync-workflow.js'
// [[CORE931]] D1: the class the `JOBS` binding names, beside it. Dormant: nothing creates an instance yet (931.4).
export { JobWorkflow } from './job-workflow.js'

// #522: the composition (`instance.js`: the registry, the operations, Gmail, Better Auth) is loaded by a dynamic import, so a cold request that `earlyAnswer` can answer from the variables alone (the unauthenticated `/mcp` 401 and the discovery documents)
// never evaluates it or reads a database. The bundler keeps the module lazy: it is evaluated at the first import().
const instance = () => import('./instance.js')

/**
 * [[CHN1068]] D6: the bundleable core. The release ships it as `worker/core.js`; every deploy generates an entry that imports it with the instance's connector files and bundles them together.
 * `connectors` is the installed list ([[CHN1066]] D5): held for the isolate ([[CHN1070]] 1070.2), so every composition built in it (the fetch handler's, the scheduled handler's, a Workflow class's) hands it to its registries and routes.
 * Ticks and Workflow bindings are [[CHN1072]].
 */
export function createInstanceWorker(connectors: readonly ConnectorDeclaration[]) {
  setInstalledConnectors(connectors)
  return {
    // [[AGT8]] D49: the execution context reaches the app so an authorisation can start the runner with `waitUntil`.
    fetch: async (req: Request, env: D1WorkerEnv, ctx: ExecutionContextLike): Promise<Response> =>
      earlyAnswer(req, env, schemaFileText) ?? (await instance()).workerFor(env).fetch(req, ctx),
    // [[CHN5]] D14: the one `scheduled` handler of the Worker; it dispatches on the cron expression.
    scheduled: async (controller: ScheduledControllerLike, env: D1WorkerEnv): Promise<void> =>
      (await instance()).workerFor(env).scheduled(controller),
  }
}

/** The core with no connector: what a config that names `core.js` as its `main` still runs (CHN1068 1068.2). */
export default createInstanceWorker([])
