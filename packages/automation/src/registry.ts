// DX1051 D4: the name of each registered declaration, which `client(env)` turns into the secret it reads. The generated entry of the shared automations
// Worker registers every declaration at its module top level, so a Workflow `run` in an isolate that never served a request still finds its name.
const names = new WeakMap<object, string>()

export function register(name: string, declaration: object): void {
  names.set(declaration, name)
}

export const registeredName = (declaration: object): string | undefined => names.get(declaration)

/** The secret an automation's key lives in: `deal-stage` reads `VIBASE_API_KEY_DEAL_STAGE` (DX1051 D2: upper-cased, `-` to `_`). */
export const keySecretName = (name: string): string => `VIBASE_API_KEY_${name.toUpperCase().replaceAll('-', '_')}`
