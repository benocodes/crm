---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

A sender's name lives on the participant. `messages.author` leaves the genesis schema and the message record, REST, MCP, CLI and SDK types, and the `message.created` event; each interaction participant is now `{ identity_id, role, name }`, with `name` the display name the channel gave for that address (null when it gave none), stored for every role by Gmail capture and by form submissions. The webhook receiver example reads its sender from the `from` participant's identity, so its agent also needs `identities:read`. The genesis changed in place: reinstall earlier instances, do not upgrade them.
