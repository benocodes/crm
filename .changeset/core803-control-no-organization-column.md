---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

The control database's tables no longer carry an `organization_id` column (invitations, webhook subscriptions, secrets, dispatch state and deliveries, API keys, connector settings, connection credentials): only `control_deployment`, the marker, has one. The three webhook keys onto `webhook_subscriptions` are plain, and the indexes lose their leading column. API keys and webhook subscriptions no longer answer `organization_id` over REST, MCP or in the SDK's types. The control pairing check (the control marker equals the CRM marker) is now the one organisation guard on control rows: the rail tick, the Gmail cron, the Gmail sync Workflow step and `owner-reset` each pass it before their first control read. The control genesis changed in place: an earlier install is reinstalled, not upgraded.
