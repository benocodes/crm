// CHN1072 group 2: the generated config and entry carry each connector Workflow (D9, 1072.3). Pure: `generateConfig` and `entrySource`; the real bundle's digest is in connector-machinery-bundle.test.ts.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'jsonc-parser'
import { generateConfig } from './config.js'
import type { ConnectorWorkflowEntry } from './connectors/names.js'
import { parseSettings } from './settings.js'
import { cleanup, stagedPackage, validSettings } from './test-kit.js'
import { InstanceRefusal } from './types.js'
import { entrySource } from './worker-build.js'

afterEach(cleanup)
const settings = (over: Record<string, unknown> = {}) => parseSettings(JSON.stringify(validSettings(over)), '/s.json')
const paths = {
  worker: '/pkg/worker/core.js',
  assets: '/pkg/assets',
  migrations: '/pkg/migrations',
  controlMigrations: '/pkg/control-migrations',
}
const base = () => parse(readFileSync(join(stagedPackage().dir, 'wrangler.base.jsonc'), 'utf8')) as Record<string, any>
const flows = [
  { id: 'acme', file: 'connectors/acme.ts', key: 'sync', className: 'AcmeSync' },
  { id: 'acme', file: 'connectors/acme.ts', key: 'back-fill', className: 'AcmeBackfill' },
] satisfies ConnectorWorkflowEntry[]
const generate = (w?: readonly ConnectorWorkflowEntry[]) =>
  (generateConfig as (...a: unknown[]) => Record<string, any>)(base(), settings(), paths, {}, w)

describe('CHN1072 group 2: the generated config', () => {
  it('a connector with two Workflows yields two bindings, names and class names, beside core’s two unchanged', () => {
    const c = generate(flows)
    const env = settings().env
    expect(c.workflows).toEqual([
      ...generate().workflows,
      { binding: 'CONNECTOR_ACME_SYNC', name: `vb-acme-sync-${env}`, class_name: 'AcmeSync' },
      { binding: 'CONNECTOR_ACME_BACK_FILL', name: `vb-acme-back-fill-${env}`, class_name: 'AcmeBackfill' },
    ])
    expect(c.workflows.slice(0, 2).map((w: { binding: string }) => w.binding)).toEqual(['GMAIL_SYNC', 'JOBS'])
  })
  it('no connector, and a connector with no Workflow, give today’s config byte for byte', () => {
    const today = JSON.stringify(generate())
    expect(JSON.stringify(generate([]))).toBe(today)
    expect(generate().workflows).toHaveLength(2)
  })
  it('a Workflow name over 64 characters for the env is refused naming the connector file', () => {
    const long = [{ id: 'acme', file: 'connectors/acme.ts', key: 'k'.repeat(31), className: 'Long' }] as const
    const run = () =>
      (generateConfig as (...a: unknown[]) => unknown)(base(), settings({ env: 'e'.repeat(30) }), paths, {}, long)
    expect(run).toThrow(InstanceRefusal)
    expect(run).toThrow(/connectors\/acme\.ts: .*64/)
  })
})

describe('CHN1072 group 2: the generated entry', () => {
  it('exports each connector Workflow class under its own name, wrapped by core, and keeps core’s two', () => {
    const text = (entrySource as (...a: unknown[]) => string)('/f', [
      {
        id: 'acme',
        file: 'connectors/acme.ts',
        workflows: [
          { key: 'sync', className: 'AcmeSync' },
          { key: 'back-fill', className: 'AcmeBackfill' },
        ],
      },
      { id: 'plain', file: 'connectors/plain.ts', workflows: [] },
    ])
    expect(text).toContain('export { GmailSyncWorkflow, JobWorkflow }')
    expect(text).toMatch(/export const AcmeSync = connectorWorkflow\(connector0, "sync"\)/)
    expect(text).toMatch(/export const AcmeBackfill = connectorWorkflow\(connector0, "back-fill"\)/)
    expect(text).not.toMatch(/connectorWorkflow\(connector1/)
    expect(text).toMatch(/import \{[^}]*connectorWorkflow[^}]*\} from "\.\/core\.js"/)
  })
  it('a folder with no Workflow generates the entry it did before (no wrapper imported)', () => {
    const text = entrySource('/f', [{ id: 'plain', file: 'connectors/plain.ts' }])
    expect(text).not.toContain('connectorWorkflow')
  })
})
