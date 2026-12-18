---
'@vibase/server-d1': minor
'@vibase/connector': minor
'@vibase/connector-sandbox': minor
---

Connector Workflows and ticks, and the author's kit. A connector can bring `workflows` (plain classes with `run(event, step, host)`, exported by the deploy under their class names, bound as `CONNECTOR_<ID>_<KEY>` and named `vb-<id>-<key>-<env>`) and a `tick` (`every_minutes` from 1 to 1440, called with the connector's host by the per-minute tick after Vibase's own work, each under a deadline, a failure logged by name); `host.workflow(name)` answers a declared Workflow's binding. The deploy now refuses a connector file whose name breaks the id rule (`connectors/Bad.ts`) before it builds, and a Workflow key, name length or tick that does not fit. `@vibase/connector` exports `createFakeHost` for a connector's own tests and the host's `ConnectorHostError` codes; the sandbox's tests run on it. The Connected accounts page labels a connector connection with its connector and provider and offers Disconnect and Remove mailbox and mail. New guide: Write a connector.
