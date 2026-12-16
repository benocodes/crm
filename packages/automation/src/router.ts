// The router of the shared automations Worker (DX1051 D5): `POST /<name>` starts that automation's Workflow with the delivery id as the instance id and answers at once.
// It checks no signature and reads no secret: the only caller is the instance Worker's service binding (D3).
import type { WorkflowBinding } from './types.js'

const answer = (status: number, body: Record<string, unknown>) => Response.json(body, { status })

/**
 * `create` with an id that already exists throws; for the router that is success (Vibase delivered this event before). The platform words the
 * error in more than one way, so the message is matched loosely, and any other error is checked by asking for the instance: if it is there, the event is already started.
 */
async function alreadyStarted(workflow: WorkflowBinding, id: string, error: unknown): Promise<boolean> {
  if (/already[\s._-]?exist/i.test(error instanceof Error ? error.message : String(error))) return true
  try {
    await workflow.get(id)
    return true
  } catch {
    return false
  }
}

export interface RouterEntry {
  /** The automation's name: its file's name, and the path it is reached at. */
  name: string
  declaration: { readonly on: readonly string[] }
  /** The Workflow binding's name on the Worker's env (`WORKFLOW_<NAME>`). */
  binding: string
}

export function createRouter(entries: readonly RouterEntry[]) {
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  return {
    async fetch(request: Request, env: Record<string, unknown>): Promise<Response> {
      const path = new URL(request.url).pathname
      const entry = byName.get(path.slice(1))
      if (!entry) {
        // [[DX1059]] D10: an unknown name is tagged for the Worker, not for an automation.
        console.log(`[automations] ${request.method} ${path}: no automation of that name (not_found)`)
        return answer(404, { error: 'not_found' })
      }
      const tag = `[automation:${entry.name}]`
      const id = request.headers.get('webhook-id')
      const seen = id ? ` webhook-id ${id}` : ''
      if (request.method !== 'POST') {
        console.log(`${tag} method_not_allowed ${request.method}${seen}`)
        return answer(405, { error: 'method_not_allowed' })
      }
      let event: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(await request.text())
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')
        event = parsed as Record<string, unknown>
      } catch {
        console.log(`${tag} invalid_body${seen}`)
        return answer(400, { error: 'invalid_body' })
      }
      if (typeof event.type !== 'string' || !entry.declaration.on.includes(event.type)) {
        console.log(`${tag} ignored ${typeof event.type === 'string' ? event.type : 'an event with no type'}${seen}`)
        return answer(200, { ignored: true })
      }
      if (!id) {
        console.log(`${tag} missing_webhook_id`)
        return answer(400, { error: 'missing_webhook_id' })
      }
      const workflow = env[entry.binding] as WorkflowBinding | undefined
      if (!workflow) {
        console.error(
          `${tag} workflow_unavailable webhook-id ${id}: the Workflow binding ${entry.binding} is not on this Worker`,
        )
        return answer(500, { error: 'workflow_unavailable' })
      }
      try {
        await workflow.create({ id, params: event })
      } catch (error) {
        if (!(await alreadyStarted(workflow, id, error))) {
          console.error(
            `${tag} workflow_unavailable webhook-id ${id}: ${error instanceof Error ? error.message : String(error)}`,
          )
          return answer(500, { error: 'workflow_unavailable' })
        }
        console.log(`${tag} already started ${event.type} webhook-id ${id}`)
        return answer(200, { received: true })
      }
      console.log(`${tag} started ${event.type} webhook-id ${id}`)
      return answer(200, { received: true })
    },
  }
}
