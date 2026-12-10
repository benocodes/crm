// Test-only. [[CORE915]]: one local D1 served by two registries in turn, which is what a redeploy that flips `taggable` does (the database stays, the Worker's registry changes). Custom tables are created once; `serve` swaps
// the registry the requests go through; `seedEdge` writes an association by SQL, as a writer that predates a neighbour rule would have left it.
import { codecs, uuidv7 } from '@vibase/storage'
import { d1Binding } from '@vibase/storage-d1'
import { createApp } from '../rest/app.js'
import { createVibaseRegistry } from '../operations.js'
import type { ObjectDeclaration } from '../custom/declaration.js'
import { defineCustomObject } from '../custom/resource.js'
import { createCustomTables } from './custom-objects.js'
import { openActionKit, type ActionKit, type Actor, type Res } from './action-kit.js'
import { fakeUserAuthenticator, mintTestUserToken } from './user-auth.js'

export const WIDGETS_KEY = 'widgets__c'
export const GADGETS_KEY = 'gadgets__c'
const fields = { name: { kind: 'text', required: true } } as const
/** The declaration of an object, taggable or not. */
export const widgets = (taggable: boolean): ObjectDeclaration =>
  ({ fields, ...(taggable ? { taggable: true } : {}) }) as unknown as ObjectDeclaration
export const gadgets = (taggable: boolean): ObjectDeclaration =>
  ({ fields, ...(taggable ? { taggable: true } : {}) }) as unknown as ObjectDeclaration

export type Flags = { widgets: boolean; gadgets: boolean }
/** `null` serves neither object: their tables stay in the database, archived. */
export const registryFor = (flags: Flags | null) =>
  createVibaseRegistry(
    flags === null
      ? {}
      : {
          definitions: [
            defineCustomObject(WIDGETS_KEY, widgets(flags.widgets)),
            defineCustomObject(GADGETS_KEY, gadgets(flags.gadgets)),
          ],
        },
  )

export interface TaggableKit {
  k: ActionKit
  /** Every scope the registry in force declares, for a request. */
  owner(): Actor
  /** Serves the next requests through a registry built with these flags. */
  serve(flags: Flags | null): void
  call(actor: Actor, method: string, path: string, body?: unknown): Promise<Res>
  /** `as the owner`. */
  api(method: string, path: string, body?: unknown): Promise<Res>
  seedEdge(a: [string, string], b: [string, string]): Promise<string>
  close(): Promise<void>
}

export async function openTaggableKit(flags: Flags, opts: { maxCascadeSetSize?: number } = {}): Promise<TaggableKit> {
  const k = await openActionKit()
  await k.reset()
  await createCustomTables(k.d1, WIDGETS_KEY, widgets(false))
  await createCustomTables(k.d1, GADGETS_KEY, gadgets(false))
  let registry = registryFor(flags)
  const build = () => {
    const binding = d1Binding(k.d1, {
      organizationId: k.organizationId,
      authProvider: 'clerk',
      authOrgId: 'org_action',
      ...(opts.maxCascadeSetSize === undefined ? {} : { maxCascadeSetSize: opts.maxCascadeSetSize }),
    })
    return createApp({
      registry,
      userAuthenticator: fakeUserAuthenticator(),
      storage: () => binding,
      clock: () => k.now(),
    })
  }
  let app = build()
  const kit: TaggableKit = {
    k,
    owner: () => ({ ...k.owner, scopes: registry.declaredScopes() }),
    serve(next) {
      registry = registryFor(next)
      app = build()
    },
    async call(actor, method, path, body) {
      const token = mintTestUserToken({
        userId: actor.id,
        organizationId: k.organizationId,
        scopes: actor.scopes,
        kind: actor.kind,
      })
      const res = await app.request(path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = res.status === 204 ? '' : await res.text()
      return { status: res.status, body: text ? JSON.parse(text) : null }
    },
    api: (method, path, body) => kit.call(kit.owner(), method, path, body),
    async seedEdge(a, b) {
      const [lo, hi] = a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]) ? [a, b] : [b, a]
      const id = uuidv7()
      const at = codecs.timestamp.write(k.now())
      await k.d1
        .prepare(
          'insert into associations (id, created_by, created_at, updated_at, a_type, a_id, b_type, b_id, relation) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(id, k.owner.id, at, at, lo[0], lo[1], hi[0], hi[1], 'related_to')
        .run()
      return id
    },
    close: () => k.close(),
  }
  return kit
}
