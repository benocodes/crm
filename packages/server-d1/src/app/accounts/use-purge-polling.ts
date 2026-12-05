// [[CHN861]] 861.6: follows each unfinished purge with `connection_purges.get`, on the shared schedule (`use-record-polling.ts`).
import type { Api } from '../session/api.js'
import type { ConnectionPurgeRecord } from '../session/types.js'
import { useRecordPolling } from '../use-record-polling.js'

export function usePurgePolling(
  api: Pick<Api, 'connectionPurge'>,
  ids: readonly string[],
  onRecord: (record: ConnectionPurgeRecord) => void,
): void {
  useRecordPolling((id) => api.connectionPurge(id), ids, onRecord)
}
