---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Public profile identities. `identities` now takes six more kinds: `linkedin`, `x`, `github`, `instagram`, `facebook` and `tiktok`. A profile may be given as a URL or a handle, and the lowercase handle is stored. Creating, the `?kind=&value=` filter and `identities.resolve` all accept either form, and `contacts.merge` moves profiles to the surviving contact. A profile always belongs to a contact: `own: true` is `400 validation_error`. A value that is not a profile of that platform is `400 invalid_identity`. Capture and form mapping still match email and phone only.

**Clients that switch on an identity's `kind` must handle six new values.** The `kind` type in the SDK is wider.

Migration `0003_profile_identity_kinds.sql` adds the six rows to `identity_kinds`. It only inserts those rows. `vibase-server upgrade` applies it; if you deploy by hand, run the migration before deploying, as for any upgrade. After a profile identity exists, do not roll the Worker back to an earlier release: it cannot read one.
