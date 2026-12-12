---
'@vibase/server-d1': patch
---

`/health` no longer lists the custom object and field names of the attached schema file: `schema` is `null`, `{ digest }` or `{ digest, error }`. `status` and the redeploy/upgrade plan name the live file by digest and show names only from the local schema file.
