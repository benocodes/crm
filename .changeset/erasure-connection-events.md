---
'@vibase/server-d1': patch
---

An erasure now also scrubs the events of a mailbox that listed the person's address among its blocked senders, and writes one new `connection.updated` for each such mailbox still connected, with its current list.
