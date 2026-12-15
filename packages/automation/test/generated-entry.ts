// A generated entry as the builder writes it (DX1051 D6), by hand: the declaration, then register at the top level, then the router.
import { createRouter, defineAutomation, register } from '../src/index.js'

export const automation = defineAutomation({ on: ['contact.created'], scopes: ['events:read', 'contacts:read'] })
register('entry-one', automation)
export default createRouter([{ name: 'entry-one', declaration: automation, binding: 'WORKFLOW_ENTRY_ONE' }])
