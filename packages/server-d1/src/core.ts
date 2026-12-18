import { WorkflowEntrypoint } from 'cloudflare:workers'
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

/**
 * [[CHN1072]] D9 (1072.2): the class a generated entry exports for one of a connector's Workflows, under the class's own name (`export const <ClassName> = connectorWorkflow(connector, '<key>')`). It is a Cloudflare
 * Workflow entrypoint of core's: its `run` resolves the host bound to the connector through the composition and calls the connector's own `run(event, step, host)`. The connector's class is constructed with the Workflow's
 * own `ctx` and `env` and need not extend `WorkflowEntrypoint` (the reader loads the declaration in Node, where `cloudflare:workers` does not exist, 1072.10). The composition is loaded inside `run`, never at module load.
 */
export function connectorWorkflow(connector: ConnectorDeclaration, key: string) {
  const Flow = connector.workflows?.[key] as unknown as
    | (new (
        ctx: unknown,
        env: unknown,
      ) => { run(event: unknown, step: unknown, host: unknown): Promise<unknown> })
    | undefined
  return class ConnectorWorkflow extends WorkflowEntrypoint<D1WorkerEnv> {
    async run(event: unknown, step: unknown): Promise<unknown> {
      try {
        if (!Flow) throw new Error(`the connector ${connector.id} declares no Workflow "${key}"`)
        const host = await (await instance()).connectorHost(this.env, connector.id)
        return await new Flow(this.ctx, this.env).run(event, step, host)
      } catch (err) {
        // [[CHN1081]] D10 (1082.1): one line per run that throws, by connector and key and the error's name, never its message, the event or the payload (the convention of `api/src/connectors/transport.ts`); the error goes on unchanged, so Cloudflare marks the instance Errored and its retry rules stand.
        console.error(
          `[connector] ${connector.id}: workflow ${key} failed (${err instanceof Error ? err.name : 'error'})`,
        )
        throw err
      }
    }
  }
}
