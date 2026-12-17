---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

A connector can own a connection. Migration `0012` adds `connections.connector` and `connections.capabilities` (both NULL for a Google connection, both set for a connector's). New operation `connections.create` (`POST /meta/v1/connections`, `connections:write`, a person only): `{ connector, address, capabilities? }` asks an installed connector to connect the address and records the connection, its own address and what it can do. Capture has one owner per address: `connections.create` with `capture` is refused `409 capture_owned` when a live connection on the address already captures, and Google's callback refuses `capture_owned` for a mailbox a connector's connection captures. The connection record gains `connector` and `capabilities` (derived for a Google connection: `capture`, and `send` with both send grants) and `provider` is any provider id; `schema.get` gains `connectors`. Dormant until the Worker passes the installed connectors in a later release: a deployed instance lists none.
