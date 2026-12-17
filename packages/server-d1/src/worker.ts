// The dev and test entry of the Worker: the core with no connector, today's behaviour. The release ships `core.ts` as `worker/core.js` ([[CHN1068]] D6).
export { default, GmailSyncWorkflow, JobWorkflow } from './core.js'
