// [[UI467]] D3: one flow for Connect Gmail and every Reconnect: the list's and the settings view's ([[CHN986]] 986.6). It starts Google's consent and
// leaves the page; a refusal is a sentence to show.
import { useRef, useState } from 'react'
import type { Api } from '../session/api.js'

// [[UI828]] D8, 830.3: a `501 provider_not_configured` on Connect. The owner meets it only in a race: their button needs a configured view.
const NOT_CONFIGURED = 'Gmail is not set up yet. Ask the workspace owner to set it up.'
const NOT_CONFIGURED_OWNER = 'Gmail is not set up yet. Set it up on the Channels card.'
const CONNECT_FAILED = 'Could not start connecting. Try again.'

export function useConnectGmail(api: Pick<Api, 'authorizeGmail'>, owner: boolean, navigate: (url: string) => void) {
  // Busy while waiting; the guard makes a second click (a row action has no disabled state) a no-op.
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const inFlight = useRef(false)
  async function connect(): Promise<void> {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setNotice(null)
    let leaving = false
    try {
      const r = await api.authorizeGmail()
      if (r.status === 200 && r.body?.authorize_url) {
        leaving = true // the page is going away: it stays busy
        navigate(r.body.authorize_url)
        return
      }
      setNotice(
        r.status === 501 && r.code === 'provider_not_configured'
          ? owner
            ? NOT_CONFIGURED_OWNER
            : NOT_CONFIGURED
          : `${CONNECT_FAILED} (${r.code ?? r.status})`,
      )
    } catch {
      setNotice(CONNECT_FAILED)
    } finally {
      if (!leaving) {
        inFlight.current = false
        setBusy(false)
      }
    }
  }
  return { connect, busy, notice }
}
