---
'@vibase/server-d1': minor
---

A field in the schema file can say `"indexed": true`, in `define` and `extend` alike. `redeploy --schema` builds a `(field, id)` index for it (plan line `index:`), drops it when the flag is removed (new plan line `unindex:`; the column and its values stay), and `schema.get` reports filters on it as indexed. At most 25 fields per object may be indexed.
