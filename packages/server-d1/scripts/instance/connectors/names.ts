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
