---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

`messages.send` takes a `category`, `outreach` (the default) or `service`, on REST, MCP, the CLI and the SDK types. A send that is not `service` to an address whose email identity belongs to a contact with `do_not_contact` is now refused with `409 recipient_do_not_contact`, naming the addresses: at submission for a direct send, and at approval for a proposal, which stays pending. A reviewer may approve it with `edited_arguments` setting `category: service`.

A send already queued when the flag is set is still delivered. An `idempotency_key` used before this release still replays. No database migration beyond `0003_do_not_contact`.
