---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Disconnecting a mailbox (`connections.delete`) is now final for capture: a page that was in flight writes nothing and the sync run ends `inactive`.
`connections.list` takes `state` (`connected`, the default, or `disconnected`, newest disconnected first), and a connection record has `disconnected_at`.
A cursor belongs to the state it came from (`400 invalid_cursor` under the other). No migration.
