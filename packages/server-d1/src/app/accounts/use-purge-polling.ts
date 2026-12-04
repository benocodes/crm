// [[CHN861]] 861.6: follows each unfinished purge with `connection_purges.get`. The first poll is 2 s out and the wait doubles to one minute, the
// rail cron's period: a large mailbox's removal lasts days. A failed poll changes nothing and the next one tries again. Leaving the page stops it.
import { useEffect, useRef } from 'react'
import type { Api } from '../session/api.js'
import type { ConnectionPurgeRecord } from '../session/types.js'

export const PURGE_POLL_FIRST_MS = 2000
export const PURGE_POLL_MAX_MS = 60_000

export function usePurgePolling(
  api: Pick<Api, 'connectionPurge'>,
  ids: readonly string[],
  onRecord: (record: ConnectionPurgeRecord) => void,
): void {
  const report = useRef(onRecord)
  report.current = onRecord
  // The set of ids as a value: a re-render with the same purges keeps the running timer and its wait.
  const key = [...ids].sort().join(' ')
  useEffect(() => {
    if (!key) return
    let stopped = false
    let wait = PURGE_POLL_FIRST_MS
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      await Promise.all(
        key.split(' ').map(async (id) => {
          try {
            const r = await api.connectionPurge(id)
            if (!stopped && r.status === 200 && r.body) report.current(r.body)
          } catch {
            // The shown status stays; the next poll asks again.
          }
        }),
      )
      if (stopped) return
      wait = Math.min(wait * 2, PURGE_POLL_MAX_MS)
      timer = setTimeout(() => void poll(), wait)
    }
    timer = setTimeout(() => void poll(), wait)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [api, key])
}
