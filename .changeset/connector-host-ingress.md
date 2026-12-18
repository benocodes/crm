---
'@vibase/connector': minor
'@vibase/server-d1': minor
---

An installed connector is live. The deploy's connector list now reaches every registry the Worker builds, so `connections.create` and `schema.get`'s `connectors` answer for real on an instance with a connector file. A connector writes through a per-call host bound to it: `host.capture` (at most 25 messages per call, through the existing capture pipeline, as the connection's owner), `setStatus`, `connections`, `settings` (its provider's owner-entered settings), `credentials` and `storeCredential` (sealed under `CREDENTIALS_KEY`). A provider that declares `ingress` is served at `/connectors/<provider>/*` with no Vibase sign-in: the request becomes events, each routed to the one connector whose claim matches (`routeEvent`, new in the kit). The kit's handler types are now exact: `connect(input)` answers `{ account_id, capabilities }` or a refusal, `send`, `reconcile` and `inject` take the host, and `CapturedMessage` has its full shape.
