import type { ApiResult } from '../session/api.js'

/** A refused request in the server's words, else its status. */
export const refusalText = (r: ApiResult<unknown>): string => r.message ?? `The request failed (${r.status}).`
