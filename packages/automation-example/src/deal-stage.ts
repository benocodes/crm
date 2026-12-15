// A deal moves stage in a workspace that has its own field on deals: the types come from `vibase gen types` for the workspace's schema file
// (`workspace/vibase.schema.json`, generated into `workspace/generated/`), so `renewal_tier__c` is a typed field of the event, not an `unknown`.
import { Automation, type AutomationEvent, defineAutomation, type WorkflowStep } from '@vibase/automation'
import { workspaceEvents, workspaceOperations } from '../workspace/generated/operations.js'

const automation = defineAutomation({
  on: ['deal.stage_changed'],
  // `events:read` lets Vibase deliver to this agent, `deals:read` is the read scope of the `deal.stage_changed` type it subscribes to, and `tasks:request_approval` is what `run` calls.
  scopes: ['events:read', 'deals:read', 'tasks:request_approval'],
  events: workspaceEvents,
  operations: workspaceOperations,
  // The subscription holds this: Vibase delivers a stage change of a strategic renewal only. A field of the workspace is a filter of `deals.list` like any other.
  where: { renewal_tier__c: 'strategic' },
})
export default automation

export class FollowUpStrategicDeal extends Automation<typeof automation> {
  async run(event: AutomationEvent<typeof automation>, step: WorkflowStep) {
    const vibase = automation.client(this.env)
    const { before, after } = event.payload
    const moved = { from: before?.stage_id ?? null, to: after.stage_id }

    return step.do('propose-follow-up', async () => {
      const request = await vibase.tasks.create.propose(
        {
          title: `Follow up on ${after.name}`,
          description: `The deal ${after.id} (owner ${after.account_owner__c ?? 'unassigned'}) moved from stage ${moved.from ?? 'none'} to ${moved.to}.`,
        },
        {
          reason: 'A strategic renewal changed stage, proposed by the automation example.',
          dedup_key: event.payload.id,
        },
      )
      return { request_id: request.id }
    })
  }
}
