---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

A webhook subscription can filter events with `where` and `becomes`. Both are optional objects in the list filter grammar (`{"direction": "inbound"}`, `{"stage_id": "in.(<won stage ids>)"}`) on `webhooks.create` and `webhooks.update`, answered on the webhook record (`null` when none). `where` delivers only events whose record matches; `becomes` only a change into matching (a create counts). Conditions are checked when written (each field must be a filter of every subscribed type, readable by the owning agent) and evaluated at dispatch on the event as the agent may read it: an event that does not match gets no delivery and the cursor passes it. Control migration `0002_webhook_conditions` adds the nullable `webhook_subscriptions.conditions` column; existing subscriptions read as no conditions, so run `vibase-server upgrade` to apply it.
