// The client of an automation (DX991 D6): the SDK client over the declaration's operation table and the agent key, whose refusals a retry cannot change end the step.
import { createClient, isVibaseError, type OperationMap, type OperationTable } from '@vibase/sdk'
import { NonRetryableError } from 'cloudflare:workflows'
import { keySecretName } from './registry.js'
import type { ClientEnv } from './types.js'

/** A 4xx answer will not change on retry, except these: the request was early (408, 425), the record moved (409) or Vibase is shedding load (429). */
const RETRYABLE_CLIENT_ERRORS = new Set([408, 409, 425, 429])

/**
 * Only the API's own answer is mapped: the error carries the status, code and message the API returned, never a request header, so the key cannot reach it.
 * Everything else (5xx, a transport failure, an abort) is rethrown as it is, which a Workflow step retries.
 */
function refine(error: unknown, name: string | undefined): unknown {
  if (isVibaseError(error) && error.status >= 400 && error.status < 500 && !RETRYABLE_CLIENT_ERRORS.has(error.status))
    return Object.assign(
      new NonRetryableError(`${tagOf(name)} vibase ${error.status} ${error.code}: ${error.message}`),
      {
        status: error.status,
        code: error.code,
      },
    )
  return error
}

/** [[DX1059]] D11: what the runtime writes on an automation's behalf starts with its name, which the shared Worker's log needs to tell them apart. */
const tagOf = (name: string | undefined): string => (name === undefined ? '[automation]' : `[automation:${name}]`)

type Callable = (...args: unknown[]) => unknown

/** One method of the client, its `.all` (an async generator) and `.propose` kept, every rejection passed through `refine`. */
function guard(method: Callable, name: string | undefined): Callable {
  const call: Callable = (...args) => {
    try {
      const result = method(...args)
      return result instanceof Promise ? result.catch((error) => Promise.reject(refine(error, name))) : result
    } catch (error) {
      throw refine(error, name)
    }
  }
  const guarded: Callable & Record<string, unknown> = Object.assign(call, {} as Record<string, unknown>)
  for (const [name, member] of Object.entries(method)) {
    if (typeof member !== 'function') continue
    guarded[name] =
      name === 'all'
        ? async function* (...args: unknown[]) {
            try {
              yield* (member as (...a: unknown[]) => AsyncGenerator<unknown>)(...args)
            } catch (error) {
              throw refine(error, name)
            }
          }
        : guard(member as Callable, name)
  }
  return guarded
}

/**
 * DX1051 D4: the key is the secret named for the automation (`VIBASE_API_KEY_<NAME>`). A declaration the entry did not register, or whose secret is absent,
 * ends the step with an error that names the secret (or the missing registration) and never a value of `env`.
 */
function keyOf(env: ClientEnv, name: string | undefined): string {
  if (name === undefined)
    throw new NonRetryableError(
      `${tagOf(undefined)} this automation is not registered, so the client cannot name it: register(name, declaration) runs in the generated entry of the automations Worker`,
    )
  const secret = keySecretName(name)
  const key = (env as unknown as Record<string, unknown>)[secret]
  if (typeof key !== 'string' || key === '')
    throw new NonRetryableError(
      `${tagOf(name)} the secret ${secret} is not set on this Worker: deploy the automation again`,
    )
  return key
}

export function makeClient<Ops extends OperationMap>(
  env: ClientEnv,
  operations: OperationTable<Ops> | undefined,
  name?: string,
) {
  const client = createClient<Ops>({ url: env.VIBASE_URL, auth: keyOf(env, name), operations }) as Record<
    string,
    Record<string, Callable>
  >
  const guarded: Record<string, Record<string, Callable>> = {}
  for (const [namespace, members] of Object.entries(client)) {
    guarded[namespace] = {}
    for (const [methodName, method] of Object.entries(members)) guarded[namespace][methodName] = guard(method, name)
  }
  return guarded as unknown as ReturnType<typeof createClient<Ops>>
}
