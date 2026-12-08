---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

`erasures.create` (`POST /meta/v1/erasures`): a workspace owner in a signed-in session erases one person. It is irreversible. The person's contacts and addresses leave every list and search at once, and the erasure runs to the end in the background (read `erasures.get`). Send exactly the contact, one of the person's addresses to confirm and the preview's `counts` as `expected_counts`. Nothing is kept or added item by item: the rules decide, and a body with any other field is refused. If anything has changed since the preview, the request is refused with the new preview.
