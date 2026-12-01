---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Public profile identities. `identities` now takes six more kinds: `linkedin`, `x`, `github`, `instagram`, `facebook` and `tiktok`. A profile may be given as a URL or a handle, and the lowercase handle is stored. Creating, the `?kind=&value=` filter and `identities.resolve` all accept either form, and `contacts.merge` moves profiles to the surviving contact. A value that is not a profile of that platform is `400 invalid_identity`. Capture and form mapping still match email and phone only.

**Clients that switch on an identity's `kind` must handle six new values.** The `kind` type in the SDK is wider.

The six kinds are rows of the `identity_kinds` table. After a profile identity exists, do not roll the Worker back to an earlier release: it cannot read one.
