// The stub of `cloudflare:workflows` (DX991 D9).
export class NonRetryableError extends Error {
  constructor(message: string, name?: string) {
    super(message)
    this.name = name ?? 'NonRetryableError'
  }
}
