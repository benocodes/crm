// @vibase/automation (DX991): write one automation file, a `defineAutomation` default export and one class that extends `Automation` and holds the steps.
export { Automation } from './automation.js'
export { defineAutomation } from './define.js'
export { register } from './registry.js'
export { createRouter } from './router.js'
export type {
  AutomationConfig,
  AutomationDeclaration,
  AutomationEnv,
  AutomationEvent,
  ClientEnv,
  Granted,
  MissingScope,
  ScopedClient,
  ScopeOf,
  WorkflowBinding,
} from './types.js'
/** Cloudflare's own step object: annotate `run(event, step: WorkflowStep)` with it. */
export type { WorkflowStep } from 'cloudflare:workers'
