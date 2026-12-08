// [[CORE875]] D25 and D30: what an erasure does not reach and what it leaves to the owner, said by the preview, by the record's operations and by
// `schema.get`'s sentence for `erasures`.

/** D25: backups and copies outside Vibase. */
export const OUT_OF_REACH =
  'Out of reach of an erasure: D1 Time Travel can restore the database to a point before it until its retention lapses (up to 30 days on Workers Paid, 7 on Free), and a restore to before an erasure brings the person back and loses the record of it, so it has to be repeated. The mailbox at Google, agents’ own stores and webhook payloads already delivered are untouched. R2 keeps no versions (the buckets Vibase uses turn none on). A removed row’s bytes may stay in free database pages until reused.'

/** D30 as amended (921.14): what the owner still has to do. The page shows it verbatim (`erasures-real.test.ts` holds its copy equal). */
export const LEFT_TO_YOU =
  'Left to you: kept records may still mention the person, and Vibase does not search free text for them, so find and remove mentions of them yourself (in notes, tasks, deals, companies, custom fields and the text of kept messages). Delete the person’s data in Gmail and in every other system that feeds Vibase or holds a copy. Mail left in Gmail can be captured again by a later sync or reconnect, and new mail with them is captured as anyone’s. An opt-out on the contact (do not contact) and a blocked-sender entry for their address are erased with them, so they no longer stop mail or sends. A custom record that requires the person’s contact (a required reference, at any depth) is erased with them, and the preview counts them by type.'
