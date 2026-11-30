import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Card, Field, FormLayout } from '@vibase/ui/components'
import { claimInstance, getClaimable, type ApiResult } from './auth-api.js'
import { MESSAGES, genericFailure } from './messages.js'
import { emailError, goTo, type PageProps } from './page.js'

/**
 * [[CORE733]] D7: the browser claim of an instance with no owner. It reads `GET /auth/claim` and no session (the page is pre-auth). Claimable is one email field; the answered invitation URL is where the person finishes.
 * Not claimable, or `409 already_claimed` on submit, is the owner message. A read that fails shows the retry message and no form: the page never guesses that the instance is claimable.
 */
export function SetupPage({ navigate = goTo }: PageProps) {
  const [state, setState] = useState<ApiResult<boolean> | undefined>(undefined)
  useEffect(() => {
    let live = true
    void getClaimable().then((r) => {
      if (live) setState(r)
    })
    return () => {
      live = false
    }
  }, [])

  if (state === undefined) return null
  if (!state.ok)
    return (
      <Card title={MESSAGES.setupTitle}>
        <Alert variant="error">{genericFailure(state.status)}</Alert>
      </Card>
    )
  return state.data ? (
    <ClaimForm navigate={navigate} onClaimed={() => setState({ ok: true, data: false })} />
  ) : (
    <Card title={MESSAGES.setupTitle}>
      <p>{MESSAGES.setupClaimed}</p>
      <a
        className="self-start text-sm underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        href="/app/sign-in"
      >
        {MESSAGES.setupSignIn}
      </a>
    </Card>
  )
}

function ClaimForm({ navigate, onClaimed }: { navigate: (path: string) => void; onClaimed: () => void }) {
  const [email, setEmail] = useState('')
  const [fieldError, setFieldError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  // One claim per submit: a second POST revokes the first one's invitation (D6). The ref holds before the disabled button is drawn, and for a submit that does not go through the button.
  const inFlight = useRef(false)

  const onSubmit = async () => {
    if (inFlight.current) return undefined
    const problem = emailError(email.trim())
    setFieldError(problem)
    if (problem) return MESSAGES.fixFields
    inFlight.current = true
    setBusy(true)
    const r = await claimInstance(email.trim())
    // A success stays busy: the browser is leaving for the invitation, and another claim would revoke it.
    if (r.ok) {
      navigate(r.data.url)
      return undefined
    }
    inFlight.current = false
    setBusy(false)
    if (r.code === 'already_claimed') {
      onClaimed()
      return undefined
    }
    if (r.status === 400) {
      setFieldError(MESSAGES.emailInvalid)
      return MESSAGES.fixFields
    }
    return genericFailure(r.status)
  }

  return (
    <FormLayout
      title={MESSAGES.setupTitle}
      onSubmit={onSubmit}
      actions={
        <Button type="submit" busy={busy}>
          {MESSAGES.setupClaim}
        </Button>
      }
    >
      <p>{MESSAGES.setupIntro}</p>
      <Field
        label="Email"
        name="email"
        type="email"
        autoComplete="email"
        value={email}
        onChange={setEmail}
        error={fieldError}
        required
      />
    </FormLayout>
  )
}
