import { describe, expect, it } from 'vitest'
import { deliveryRecord } from './operations.js'
import { DELIVERY_CANCEL_CODES, DELIVERY_FAILURE_CODES } from './sender.js'

// [[API1050]] D8: the failure-code list is the contract. The constants hold the two codes of the automation transport, and the OpenAPI description of `last_error` names every code of both lists.
describe('the delivery failure codes (D8)', () => {
  it('hold no_binding and automation_mismatch beside the HTTP codes', () => {
    expect([...DELIVERY_FAILURE_CODES]).toEqual([
      'timeout',
      'connection_failed',
      'http_status',
      'redirect',
      'sender_failed',
      'no_binding',
      'automation_mismatch',
    ])
  })
  it("last_error's description lists every failure and cancel code", () => {
    const description = deliveryRecord.shape.last_error.description ?? ''
    for (const code of [...DELIVERY_FAILURE_CODES, ...DELIVERY_CANCEL_CODES]) expect(description, code).toContain(code)
  })
})
