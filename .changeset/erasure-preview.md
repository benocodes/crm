---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Adds `erasures.preview` (`POST /meta/v1/erasures/preview`, MCP tool `erasures_preview`): what erasing one person's data would do, by fixed rules. It shows who they are, their team and the other people in their conversations, and `counts`: how many records of each type would be erased, how many kept records they took part in or were linked to (each counted once), and the rows naming them that are cleared from what is kept. It also shows what blocks the erasure and the jobs that would run first. Nothing is listed item by item, and nothing can be chosen. It writes nothing.

Only a workspace owner in a signed-in session may call it: agents get `403 user_required`, the `vibase` CLI and every connector `403 session_required`, other members `403 owner_required`. It cannot be proposed, and is unavailable on an instance with `--auth none`.
