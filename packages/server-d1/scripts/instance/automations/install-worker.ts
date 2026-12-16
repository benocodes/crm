// The install front-ends' half of [[DX1051]] D7 ([[DX1054]], 1052.8): `setup` and `button-install` deploy an instance Worker that is bound to the automations Worker, and Cloudflare is not told
// about a binding to a Worker that is not there, so the empty automations Worker is created first when it is absent. Present: left alone, never re-uploaded, its secrets never touched.
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { CfApiError, readWorkerSettings } from '../cf-api.js'
import type { Credentials } from '../../setup/types.js'
import type { InstanceDeps, RunResult } from '../types.js'
import { makeSharedBuilder, type SharedBuildRequest } from './build-shared.js'
import { placeAutomations, type WorkerPlacement } from './placement.js'
import { dirname } from 'node:path'
import { uploadArgs } from './upload.js'

export type Ensured =
  | { kind: 'present'; worker: string }
  | { kind: 'would-create'; worker: string }
  | { kind: 'created'; worker: string }
  | { kind: 'failed'; worker: string; detail: string }

export interface EnsureOptions {
  deps: InstanceDeps
  creds: Credentials
  /** The instance's environment name: the Worker is `vb-automations-<env>`. */
  env: string
  /** The instance's API origin: the Worker's `VIBASE_URL`. */
  origin: string
  dryRun: boolean
  /** One wrangler call, with the run's Cloudflare credentials. */
  run(args: string[], cwd: string): RunResult
  /** Masks a secret value and cuts a wrangler message to what the line may show. */
  tail(r: RunResult): string
}

/** Reads the automations Worker (the account's answer, not the instance's host) and creates the empty one only when Cloudflare says there is none ("no such script", [[DX1054]]); any other failed read is a failure, never absence. */
export async function ensureSharedWorker(o: EnsureOptions): Promise<Ensured> {
  // [[DX1059]] D7: every Worker of the placement, so the instance Worker's bindings all have a Worker behind them; the first failure ends it, else the strongest news is the answer.
  const results: Ensured[] = []
  for (const placement of placeAutomations({ env: o.env, names: [] })) {
    const done = await ensureOne(o, placement)
    if (done.kind === 'failed') return done
    results.push(done)
  }
  return results.find((r) => r.kind === 'created') ?? results.find((r) => r.kind === 'would-create') ?? results[0]!
}

async function ensureOne(o: EnsureOptions, placement: WorkerPlacement): Promise<Ensured> {
  const worker = placement.worker
  try {
    if ((await readWorkerSettings(o.creds, worker, o.deps.fetch)) !== null) return { kind: 'present', worker }
  } catch (e) {
    const why = e instanceof CfApiError ? `HTTP ${e.status}` : e instanceof Error ? e.message : 'failed'
    return {
      kind: 'failed',
      worker,
      detail: `the read of ${worker} failed (${why}): the instance Worker was not deployed`,
    }
  }
  if (o.dryRun) return { kind: 'would-create', worker }
  // A scratch folder: the empty build reads no automation file, so it needs no instance folder (a Deploy button clone has none).
  const scratch = mkdtempSync(join(o.deps.tmpRoot, 'automations-worker-'))
  try {
    const request: SharedBuildRequest = { folderDir: scratch, env: o.env, vibaseUrl: o.origin, placement }
    // Always the real builder (1054.12): the test kits answer its bundling call; no dispatch on what the deps hold.
    const { configPath, digest, digests } = await makeSharedBuilder(o.deps, new Map())(request)
    const r = o.run(uploadArgs({ worker, origin: o.origin, digest, digests, configPath }), dirname(configPath))
    if (r.status !== 0)
      return {
        kind: 'failed',
        worker,
        detail: `wrangler deploy of ${worker} failed (exit ${r.status ?? 'none'}): ${o.tail(r)}: the instance Worker was not deployed`,
      }
    return { kind: 'created', worker }
  } catch (e) {
    return {
      kind: 'failed',
      worker,
      detail: `${worker}: ${e instanceof Error ? e.message : 'failed'}: the instance Worker was not deployed`,
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
