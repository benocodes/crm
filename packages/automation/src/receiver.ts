// The receiver, `fetch` of a declaration (DX991 D3, D5): verify, filter, start one Workflow run keyed by the event id, answer at once. No work happens in the request beyond that (API7 D21).
import type { AutomationEnv, WorkflowBinding } from './types.js'
import { verifyWebhook } from './verify.js'

const answer = (status: number, body: Record<string, unknown>) => Response.json(body, { status })

/**
 * `create` with an id that already exists throws; for the receiver that is success (Vibase delivered this event before). The platform words the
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

export interface ReceiverConfig {
  on: readonly string[]
  when?: (event: never) => boolean
}

export function createReceiver(config: ReceiverConfig) {
  return async (request: Request, env: Pick<AutomationEnv, 'WEBHOOK_SECRET' | 'AUTOMATION'>): Promise<Response> => {
    if (request.method !== 'POST') return answer(405, { error: 'method_not_allowed' })
    const body = await request.text()
    const verdict = await verifyWebhook({ secret: env.WEBHOOK_SECRET, headers: request.headers, body })
    if (!verdict.ok) return answer(401, { error: 'invalid_signature' })
    let event: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(body)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')
      event = parsed as Record<string, unknown>
    } catch {
      return answer(400, { error: 'invalid_body' })
    }
    if (typeof event.type !== 'string' || !config.on.includes(event.type)) return answer(200, { ignored: true })
    if (config.when) {
      // A predicate that throws must not 500: Vibase would retry an event that throws every time until it is dead (D3).
      try {
        if (!config.when(event as never)) return answer(200, { ignored: true })
      } catch {
        return answer(200, { ignored: true })
      }
    }
    const id = request.headers.get('webhook-id') as string
    try {
      await env.AUTOMATION.create({ id, params: event })
    } catch (error) {
      if (!(await alreadyStarted(env.AUTOMATION, id, error))) return answer(500, { error: 'workflow_unavailable' })
    }
    return answer(200, { received: true })
  }
}
