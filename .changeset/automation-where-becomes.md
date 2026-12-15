---
'@vibase/automation': minor
'@vibase/sdk': minor
'@vibase/server-d1': minor
---

An automation declares which events start it with `where` and `becomes`, in place of `when`. `defineAutomation({ on: ['deal.stage_changed'], becomes: { stage_id: { in: wonStageIds } }, where: { amount_minor: { gte: 10_000_000 } } })` takes the SDK's typed filters, keyed by the filters of the list operation of each resource in `on`: a field that is not a filter of every type in `on`, an operator its kind lacks or an operand of the wrong type is a type error, a workspace's own `__c` fields included. `when` is gone from the declaration and the receiver, which no longer checks anything beyond `on`: `vibase-server automations deploy` writes `where` and `becomes` to the automation's subscription, so Vibase sends only the events that meet them, and a subscription that differs from the file counts as a change in the plan. A deploy against a server from before webhook conditions fails at the subscription step with the server's message; run it again after `vibase-server upgrade`. The generated SDK files carry the link from each event type to its list operation (`x-vibase-list` in the `api` document, `list` in the event table, `BuiltInEventsLists`), so run `vibase gen types` again for a workspace's own types. `@vibase/sdk` also exports `serialiseFilter` and `builtInOperations`.
