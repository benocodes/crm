---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

A mailbox purge or an erasure that keeps failing now says so on its record: `connection_purges` and `erasures` gain a read-only `failure` (`{ code, at, attempts, retry_at }`, or `null`) on list and get over REST, MCP, the CLI and the SDK. The Connected accounts and Erasures pages show "The last attempt failed. Vibase retries automatically." under a job with a failure. `status` is unchanged and the field is in no event.
