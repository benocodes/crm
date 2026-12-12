---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

The instance now publishes its event catalog in `/api/v1/openapi.json`, in the OpenAPI 3.1 `webhooks` section: one entry per event type a webhook subscription can receive, with the shape of `before` and `after` per resource type (custom objects and `__c` fields included). The SDK's generated types carry the same section. `webhooks.create` and `webhooks.update` now answer `400 unknown_event_type` for an action no resource emits (`deal.stage_change`); existing subscriptions are left as they are.
