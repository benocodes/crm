// The names a connector's Workflows get (CHN1072 D9, 1072.3): the binding the host reads, the Cloudflare Workflow name a deploy creates, and the refusal of a name Cloudflare would not take.
import { connectorWorkflowBinding } from '@vibase/api'
import { InstanceRefusal } from '../types.js'

/** Cloudflare's longest Workflow name. */
export const WORKFLOW_NAME_MAX = 64

/** One connector Workflow, as the generated config and entry need it. `file` is the connector file, for the words of a refusal. */
export interface ConnectorWorkflowEntry {
  id: string
  file: string
  key: string
  className: string
}

export const connectorWorkflowName = (connectorId: string, key: string, env: string): string =>
  `vb-${connectorId}-${key}-${env}`

/** The config entry of one connector Workflow (D9). */
export function workflowConfig(w: ConnectorWorkflowEntry, env: string) {
  return {
    binding: connectorWorkflowBinding(w.id, w.key),
    name: connectorWorkflowName(w.id, w.key, env),
    class_name: w.className,
  }
}

/** Every Workflow whose name would pass 64 characters on `env`, as a refusal each naming the connector file. */
export function workflowNameProblems(workflows: readonly ConnectorWorkflowEntry[], env: string): string[] {
  return workflows.flatMap((w) => {
    const name = connectorWorkflowName(w.id, w.key, env)
    return name.length <= WORKFLOW_NAME_MAX
      ? []
      : [
          `${w.file}: its Workflow "${w.key}" would be named ${name} (${name.length} characters; Cloudflare allows ${WORKFLOW_NAME_MAX}): shorten the connector id or the Workflow key`,
        ]
  })
}

export function refuseLongWorkflowNames(workflows: readonly ConnectorWorkflowEntry[], env: string): void {
  const problems = workflowNameProblems(workflows, env)
  if (problems.length > 0) throw new InstanceRefusal(problems.join('\n'))
}

/** [[CHN1081]] D9 (1081.2, 1081.3): the plan's lines for the connector Workflows. `live`: the live Worker's workflow bindings by binding name (to the Workflow's name), `null` with no Worker. */
export function connectorWorkflowLines(
  workflows: readonly ConnectorWorkflowEntry[],
  env: string,
  live: Readonly<Record<string, string>> | null,
): string[] {
  const planned = new Set(workflows.map((w) => connectorWorkflowBinding(w.id, w.key)))
  const bound = workflows.map((w) => {
    const state = live?.[connectorWorkflowBinding(w.id, w.key)] !== undefined ? 'bound' : 'new: this deploy binds it'
    return `connector workflow: ${connectorWorkflowName(w.id, w.key, env)} (connector ${w.id}), ${state}`
  })
  // A live binding with a connector's prefix that this upload no longer carries: its Workflow is never deleted by a deploy.
  const left = Object.entries(live ?? {})
    .filter(([binding]) => binding.startsWith('CONNECTOR_') && !planned.has(binding))
    .map(
      ([, name]) =>
        `connector workflow: ${name} stays in the Cloudflare account, idle, until you delete it (its connector is no longer installed)`,
    )
  return [...bound, ...left]
}
