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
      const entry = byName.get(new URL(request.url).pathname.slice(1))
      if (!entry) return answer(404, { error: 'not_found' })
      if (request.method !== 'POST') return answer(405, { error: 'method_not_allowed' })
      let event: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(await request.text())
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')
        event = parsed as Record<string, unknown>
      } catch {
        return answer(400, { error: 'invalid_body' })
      }
      if (typeof event.type !== 'string' || !entry.declaration.on.includes(event.type))
        return answer(200, { ignored: true })
      const id = request.headers.get('webhook-id')
      if (!id) return answer(400, { error: 'missing_webhook_id' })
      const workflow = env[entry.binding] as WorkflowBinding | undefined
      if (!workflow) return answer(500, { error: 'workflow_unavailable' })
      try {
        await workflow.create({ id, params: event })
      } catch (error) {
        if (!(await alreadyStarted(workflow, id, error))) return answer(500, { error: 'workflow_unavailable' })
      }
      return answer(200, { received: true })
    },
  }
}
