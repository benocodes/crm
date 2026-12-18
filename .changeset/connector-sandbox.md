---
'@vibase/server-d1': minor
'@vibase/connector-sandbox': minor
---

The sandbox, `@vibase/connector-sandbox`: an email connector with no provider behind it, released beside the kit and joined to the fixed version group. Install it with one line in `connectors/sandbox.ts`, connect an address, inject inbound mail with the new `messages.inject` (`POST /api/v1/messages/inject`, `messages:write`), and reply with `messages.send`, which now sends through any connector connection that can send. `connections.delete` and `connections.purge` work on a connector's connection (the purge record's `provider` is the provider id) and tell the connector once, after the unit. `release:check` composes the Worker with the released sandbox.
