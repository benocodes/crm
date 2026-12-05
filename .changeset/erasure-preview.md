---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Adds `erasures.preview` (`POST /meta/v1/erasures/preview`, MCP tool `erasures_preview`): what erasing one person's data would do. It shows who they are, what would be erased, kept and listed for review, what blocks the erasure and the jobs that would run first, with each list cut at 500 per record type and complete counts. It writes nothing, and nothing can erase yet.

Only a workspace owner in a signed-in session may call it: agents get `403 user_required`, the `vibase` CLI and every connector `403 session_required`, other members `403 owner_required`. It cannot be proposed, and is unavailable on an instance with `--auth none`.
