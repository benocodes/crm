---
'@vibase/server-d1': minor
---

`vibase-server setup`'s Gmail line on `--auth none` now says Gmail is set at install only and that setup accepts a re-run only before there is an owner or a custom schema, and the closing operator hint no longer tells anyone to re-run setup with `--operator-agent`. The server README and the deployment docs say setup installs or resumes an unfinished install, refuse once there is an owner or a custom schema, and name the command for each job.
