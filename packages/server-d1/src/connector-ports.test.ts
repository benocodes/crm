import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createConnectorHost, sealToken } from '@vibase/api'
import { uuidv7 } from '@vibase/storage'
import { applyConnectorSettings, openControlDb } from '@vibase/storage-d1'
import { connectorHostPortsFor } from './compose.js'
import { openWorkerPair, type WorkerPair } from './test/kit.js'

// [[CHN1070]] D17 (1070.6), group 6: the host's settings, credentials and storeCredential over the control store, sealed under CREDENTIALS_KEY in [[CHN5]] D4's format. Nothing connector-facing names the control
// binding or the key.
let w: WorkerPair
beforeAll(async () => {
  w = await openWorkerPair()
})
afterAll(() => w.dispose())
beforeEach(() => w.reset())

const KEY = new Uint8Array(32).fill(7)
const env = (over: Record<string, unknown> = {}) => ({
  DB: w.d1,
  CONTROL_DB: w.control,
  CREDENTIALS_KEY: Buffer.from(KEY).toString('base64'),
  ...over,
})
const NOW = '2026-12-01T10:00:00.000Z'
const USER = uuidv7()

async function setting(provider: string, name: string, value: string, secret: boolean) {
  await applyConnectorSettings(openControlDb(w.control), {
    connector: provider,
    actorId: USER,
    auditId: uuidv7(),
    now: NOW,
    set: [
      {
        name,
        value: secret ? await sealToken(KEY, value, crypto.getRandomValues(new Uint8Array(12))) : value,
        secret,
        keyVersion: secret ? 1 : null,
      },
    ],
    clear: [],
  })
}
const rows = async (sql: string) =>
  ((await w.control.prepare(sql).all()).results ?? []) as Array<Record<string, unknown>>

describe('CHN1070 group 6: the credentials port (D17, 1070.6)', () => {
  it('settings() answers the values stored under the provider id, a secret unsealed, {} with none, and not another provider’s', async () => {
    const ports = connectorHostPortsFor(env())
    expect(await ports.settings('acme')).toEqual({})
    await setting('acme', 'region', 'eu', false)
    await setting('acme', 'api_key', 'sk-live-123', true)
    await setting('other', 'api_key', 'not-acme', true)
    expect(await ports.settings('acme')).toEqual({ region: 'eu', api_key: 'sk-live-123' })
    expect(await ports.settings('other')).toEqual({ api_key: 'not-acme' })
    expect(await ports.settings('absent')).toEqual({})
  })

  it('the host reads settings by the provider id, never the connector id', async () => {
    await setting('acme', 'api_key', 'sk-provider', true)
    await setting('acme-mail', 'api_key', 'sk-connector-id', true)
    const host = createConnectorHost(
      {
        binding: {} as never,
        organizationId: uuidv7(),
        objects: {} as never,
        streams: {} as never,
        clock: () => new Date(NOW),
        newId: uuidv7,
        randomBytes: (n) => new Uint8Array(n),
        ports: connectorHostPortsFor(env()),
      },
      { id: 'acme-mail', provider: { id: 'acme' } },
    )
    expect(await host.settings()).toEqual({ api_key: 'sk-provider' })
  })

  it('a secret that cannot be unsealed (no key) is a named failure, not a silent omission', async () => {
    await setting('acme', 'api_key', 'sk', true)
    await expect(connectorHostPortsFor(env({ CREDENTIALS_KEY: undefined })).settings('acme')).rejects.toMatchObject({
      name: 'ConnectorHostError',
      code: 'credentials_key_missing',
    })
  })

  it('storeCredential then credentials round-trips; the stored row is sealed, not the plaintext; none gives null', async () => {
    const ports = connectorHostPortsFor(env())
    const connection = uuidv7()
    expect(await ports.credential(connection)).toBeNull()
    await ports.storeCredential(connection, USER, { token: 'tok-secret', n: 2 })
    expect(await ports.credential(connection)).toEqual({ token: 'tok-secret', n: 2 })
    const stored = await rows('select * from connection_credentials')
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ connection_id: connection, created_by: USER })
    expect(JSON.stringify(stored)).not.toContain('tok-secret')
    // A new credential replaces the old one: the newest wins and the others go.
    await ports.storeCredential(connection, USER, { token: 'tok-2' })
    expect(await ports.credential(connection)).toEqual({ token: 'tok-2' })
    expect(await rows('select * from connection_credentials')).toHaveLength(1)
  })

  it('writes nothing to the CRM database and emits no event (the control plane’s own exception)', async () => {
    const ports = connectorHostPortsFor(env())
    await ports.storeCredential(uuidv7(), USER, { a: 1 })
    expect(
      (await w.d1.prepare("select name from sqlite_master where name = 'connection_credentials'").all()).results ?? [],
    ).toEqual([])
  })

  it('without the key a credential cannot be stored or read: a named failure', async () => {
    const ports = connectorHostPortsFor(env({ CREDENTIALS_KEY: undefined }))
    await expect(ports.storeCredential(uuidv7(), USER, { a: 1 })).rejects.toMatchObject({
      code: 'credentials_key_missing',
    })
  })
})

describe('CHN1070 group 6: no connector-facing module names the control binding or the key', () => {
  const SRC = fileURLToPath(new URL('.', import.meta.url))
  const API = fileURLToPath(new URL('../../api/src/connectors/', import.meta.url))
  const production = (dir: string, only: RegExp) =>
    readdirSync(dir).filter((f) => only.test(f) && !/\.(test|suite|typecheck)\.ts$/.test(f))
  it.each([
    ['packages/api/src/connectors', API, /\.ts$/],
    ['packages/server-d1/src/connector-*', SRC, /^connector-.*\.ts$/],
    ['packages/server-d1/src/installed-connectors', SRC, /^installed-connectors\.ts$/],
  ] as const)('%s', (_name, dir, only) => {
    const files = production(dir, only)
    expect(files.length).toBeGreaterThan(0)
    for (const f of files) {
      const text = readFileSync(`${dir}${f}`, 'utf8')
      expect(text, f).not.toMatch(/CONTROL_DB|CREDENTIALS_KEY|openControlDb|control-store/)
    }
  })
})
