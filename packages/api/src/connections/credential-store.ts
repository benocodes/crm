// The connection credentials' port ([[CORE758]] D8): the sealed refresh token of each connected account, held in the control plane. Composition builds it from the control store and binds the
// instance's organisation when it does, so no call passes one and no module of this package holds a control handle. A row is never changed in place: a new token is a new row, and the newest wins.
// The port takes and returns sealed text only (`sealToken`, `openToken`). Its writes add no audit row and no event ([[CORE758]] D12).

/** What a reader gets of a connection's newest credential. */
export interface StoredCredential {
  id: string
  /** The sealed refresh token. */
  sealed: string
  /** The `CREDENTIALS_KEY_VERSION` it was sealed under. */
  keyVersion: number
}

/** A row to write. */
export interface NewCredential extends StoredCredential {
  connectionId: string
  /** The principal the row is attributed to. */
  createdBy: string
  /** ISO-8601 with milliseconds: what "newest" is judged by, the id breaking a tie. */
  createdAt: string
}

export interface CredentialStore {
  /** The connection's latest row by `createdAt`, then by `id`; null when it has none. */
  newest(connectionId: string): Promise<StoredCredential | null>
  insert(row: NewCredential): Promise<void>
  /** Inserts `row` and deletes the connection's other rows, all or nothing. */
  rotate(row: NewCredential): Promise<void>
  deleteOthers(connectionId: string, keepId: string): Promise<void>
  deleteById(id: string): Promise<void>
  deleteAll(connectionId: string): Promise<void>
}
