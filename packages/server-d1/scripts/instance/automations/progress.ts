/** Where a run is, for the message a failure prints: until the first `begin`, nothing has been changed. */
export class Progress {
  at: { name: string; step: string } | null = null
  /** The session's masking, once there is a session. */
  redact = (text: string): string => text
  begin(name: string, step: string): void {
    this.at = { name, step }
  }
}
