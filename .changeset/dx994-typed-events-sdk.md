---
'@vibase/sdk': minor
'@vibase/cli': minor
---

Typed events. `@vibase/sdk` exports `BuiltInEvents` (each event type to the event a webhook delivers), `builtInEvents` (each type's `resource_type` and `action`) and the helper types `EventTypeOf`, `EventOf`, `AnyEventOf` and `EventTable`. `vibase gen types` now also writes `WorkspaceEvents` and `workspaceEvents`, custom objects and `__c` fields included. Against an instance that does not publish its event catalog yet, both are empty.
