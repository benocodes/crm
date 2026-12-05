// [[CHN861]] 861.6, 861.8 ([[CORE880]] shares it): follows each unfinished background job's record by reading it again. The first poll is 2 s out and
// the wait doubles to one minute, the rail cron's period: a large job lasts days. A failed poll changes nothing and the next one tries again. Leaving the
// page stops it.
import { useEffect, useRef } from 'react'
import type { ApiResult } from './session/api.js'

export const POLL_FIRST_MS = 2000
export const POLL_MAX_MS = 60_000

export function useRecordPolling<T>(
  read: (id: string) => Promise<ApiResult<T>>,
  ids: readonly string[],
  onRecord: (record: T) => void,
): void {
  const latest = useRef({ read, onRecord })
  latest.current = { read, onRecord }
  // The set of ids as a value: a re-render with the same jobs keeps the running timer and its wait.
  const key = [...ids].sort().join(' ')
  useEffect(() => {
    if (!key) return
    let stopped = false
    let wait = POLL_FIRST_MS
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      await Promise.all(
        key.split(' ').map(async (id) => {
          try {
            const r = await latest.current.read(id)
            if (!stopped && r.status === 200 && r.body) latest.current.onRecord(r.body)
          } catch {
            // The shown status stays; the next poll asks again.
          }
        }),
      )
      if (stopped) return
      wait = Math.min(wait * 2, POLL_MAX_MS)
      timer = setTimeout(() => void poll(), wait)
    }
    timer = setTimeout(() => void poll(), wait)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [key])
}
