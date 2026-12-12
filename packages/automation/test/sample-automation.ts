// A file written against the package the way an author writes one (DX991 D1): loaded by `src/loadable.test.ts` under the `cloudflare:*` stubs.
import { Automation, type AutomationEvent, defineAutomation, type WorkflowStep } from '../src/index.js'

const automation = defineAutomation({
  on: ['contact.created', 'deal.stage_changed'],
  scopes: ['events:read', 'contacts:read', 'deals:request_approval'],
})
export default automation

export const THRESHOLD = 3

export class SampleAutomation extends Automation<typeof automation> {
  async run(event: AutomationEvent<typeof automation>, step: WorkflowStep) {
    const loaded = await step.do('load', async () => event.payload.resource_id)
    return loaded
  }
}
