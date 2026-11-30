---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

A public profile identity can be marked as your organisation's own (`own: true`), under the same rules as `email` and `phone`: pass exactly one of `contact_id` or `own: true`, and only a signed-in person can mark an identity own or give an own identity to a contact (`403 user_required` for an agent). Capture and form mapping still match email and phone only.
