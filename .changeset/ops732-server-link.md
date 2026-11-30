---
'@vibase/server-d1': minor
---

New command `vibase-server link --worker <name>` connects a machine to an instance that is already deployed (lost files, a new machine, or one another tool installed): it reads the live Worker and writes the settings file and, when there is none, the secrets file with the two Cloudflare values. It changes nothing on Cloudflare and never overwrites a settings file. It needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (the environment, or an existing secrets file); `--env` is only needed for a Clerk instance, and `--schema <path>` (the exact deployed file) for an instance with a custom schema. `--dry-run` shows what it found and writes nothing.
