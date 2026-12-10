---
'@vibase/server-d1': minor
---

A custom object in the schema file can say `"taggable": true`. Its records can then be put on a tag (`associations create`), its list and aggregate filter by `tag_id` and `tag`, and `schema.get` reports `taggable` per table. Turning the flag off deletes nothing: the tag links are kept, hidden from the API, and shown again when it is turned back on. Deleting a custom record now removes its links too, as deleting a task does.
