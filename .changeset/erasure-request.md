---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

`erasures.create` (`POST /meta/v1/erasures`): a workspace owner in a signed-in session erases one person. It is irreversible. The person's contacts and addresses leave every list and search at once, and the erasure runs to the end in the background (read `erasures.get`). Send the preview's counts back and one of the person's addresses to confirm.
