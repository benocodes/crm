// The example's Worker entry, written by hand in the shape `vibase-server automations deploy` generates for a folder (DX1051 D6): every automation's class re-exported,
// every declaration registered at the module's top level (so `client(env)` finds its key by name even in a Workflow run that never served a request), and the router as the handler.
import { createRouter, register } from '@vibase/automation'
import dealStage, { FollowUpStrategicDeal } from './deal-stage.js'
import replyToInbound, { ReplyToInbound } from './reply-to-inbound.js'

export { FollowUpStrategicDeal, ReplyToInbound }

register('deal-stage', dealStage)
register('reply-to-inbound', replyToInbound)

export default createRouter([
  { name: 'deal-stage', declaration: dealStage, binding: 'WORKFLOW_DEAL_STAGE' },
  { name: 'reply-to-inbound', declaration: replyToInbound, binding: 'WORKFLOW_REPLY_TO_INBOUND' },
])
