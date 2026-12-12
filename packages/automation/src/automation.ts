// The base class of an automation (DX991 D4): a plain class over `WorkflowEntrypoint` with no `run` and no constructor logic, so the author's own `run` is
// the method Cloudflare draws the diagram from. It only types `this.env`.
import { WorkflowEntrypoint } from 'cloudflare:workers'
import type { AutomationEnv, AutomationPayload } from './types.js'

/** `Automation<typeof automation>`, or `Automation<typeof automation, { OPENAI_API_KEY: string }>` for the bindings the author adds. */
export class Automation<D = unknown, Extra = Record<never, never>> extends WorkflowEntrypoint<
  AutomationEnv & Extra,
  AutomationPayload<D>
> {}
