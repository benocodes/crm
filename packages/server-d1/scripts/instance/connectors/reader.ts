// The connectors reader (CHN1066 D5, D7, D8), on the automations' machinery: build each file with the folder's pinned wrangler (`cloudflare:*` stays external), import the bundle in
// a child Node process and read the default export as plain data, then run the static checks. **Dormant:** no deploy path calls it until CHN1068 joins it to them.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { InstanceRefusal, type InstanceDeps } from '../types.js'
import { connectorCacheDir, requireConnectorKit, serverVersion } from '../automations/cache.js'
import { bundle, folderEntries, loadFailure, runChild, type AutomationEntry } from '../automations/reader.js'
import { checkConnectors, ID_PATTERN, type RawConnector } from './check.js'
import { CONNECTOR_RUN } from './reader-child.js'

/** One connector as the deploy needs it. */
export interface ConnectorRead {
  id: string
  /** The file, relative to the folder. */
  file: string
  provider: string
  channels: string[]
  capabilities: string[]
  receives?: { where?: Record<string, string[]> }
  /** The connector's Workflows: each key with its class name (the entry exports the class under it, 1072.3). */
  workflows: Array<{ key: string; className: string }>
  /** The connector's schedule (1072.4), when it has one. */
  tick?: { every_minutes: number }
  /** A hash of the connector's own bundle: the plan says "unchanged" by it (CHN1068). */
  digest: string
}
export interface ConnectorsRead {
  connectors: ConnectorRead[]
  /** Every refusal of the folder, together; empty means the folder is good to deploy. */
  problems: string[]
}
export type ConnectorEntry = AutomationEntry

/** D5: `connectors/<id>.ts` and `connectors/<id>/index.ts`; a `_` folder is shared code (DX1059's rule, one function). */
export const connectorEntries = (folderDir: string): ConnectorEntry[] =>
  folderEntries(folderDir, 'connectors', 'connector')

interface ChildResult extends Omit<RawConnector, 'file' | 'stem'> {
  ok: boolean
  message?: string
}

/** Reads one connector file: its raw declaration and the digest of its bundle, or the refusal that stopped it. */
function readFile(deps: InstanceDeps, folderDir: string, entry: ConnectorEntry): { raw: RawConnector; digest: string } {
  const root = join(connectorCacheDir(folderDir, entry.name), 'read')
  const bundlePath = bundle(deps, folderDir, entry.name, entry.entry, { root, crossImports: false })
  const r = runChild<ChildResult>(deps, folderDir, entry.entry, bundlePath, root, CONNECTOR_RUN)
  if (!r.ok) throw loadFailure(entry.entry, r.message ?? 'failed')
  const { ok: _ok, message: _message, ...declaration } = r
  return {
    raw: { ...declaration, file: entry.entry, stem: entry.name },
    digest: createHash('sha256').update(readFileSync(bundlePath)).digest('hex').slice(0, 16),
  }
}

/**
 * D5, D7, D8: reads every connector of the folder and checks them. A file that cannot be built or loaded is a problem and the others are still read, so
 * one run reports everything. With no connector file the folder needs nothing (no kit, no wrangler run).
 */
export function readConnectors(deps: InstanceDeps, folderDir: string): ConnectorsRead {
  const problems: string[] = []
  let entries: ConnectorEntry[]
  try {
    entries = connectorEntries(folderDir)
  } catch (e) {
    if (e instanceof InstanceRefusal) return { connectors: [], problems: [e.message] }
    throw e
  }
  if (entries.length === 0) return { connectors: [], problems }
  try {
    requireConnectorKit(folderDir, deps.packageDir)
  } catch (e) {
    if (e instanceof InstanceRefusal) return { connectors: [], problems: [e.message] }
    throw e
  }
  const version = serverVersion(deps.packageDir)
  const read: { raw: RawConnector; digest: string }[] = []
  for (const entry of entries) {
    // #1073: the file name becomes the build's name (wrangler refuses a capital, with its own words about `read-Bad`): the id rule is checked first, in the reader's.
    if (!ID_PATTERN.test(entry.name)) {
      problems.push(
        `${entry.entry}: its file name "${entry.name}" is not a connector id (${ID_PATTERN.source}): use lower case letters, digits and -, starting with a letter, at most 32 characters, and name the connector the same`,
      )
      continue
    }
    try {
      read.push(readFile(deps, folderDir, entry))
    } catch (e) {
      if (!(e instanceof InstanceRefusal)) throw e
      problems.push(e.message)
    }
  }
  problems.push(
    ...checkConnectors(
      read.map((r) => r.raw),
      version,
    ),
  )
  const connectors = read
    .filter((r) => checkConnectors([r.raw], version).length === 0)
    .map(({ raw, digest }): ConnectorRead => {
      const receives = raw.receives as ConnectorRead['receives']
      return {
        id: raw.id as string,
        file: raw.file,
        provider: (raw.provider as { id: string }).id,
        channels: raw.channels as string[],
        capabilities: raw.capabilities as string[],
        ...(receives !== undefined && receives !== null ? { receives } : {}),
        workflows: (raw.workflows ?? []).flatMap((className, i) =>
          className === null ? [] : [{ key: (raw.workflowKeys ?? [])[i] as string, className }],
        ),
        ...(raw.tick ? { tick: { every_minutes: raw.tick.every_minutes as number } } : {}),
        digest,
      }
    })
  return { connectors, problems }
}
