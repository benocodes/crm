---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

An execution's outcome is stored once, on its `action_executions` row. An action request no longer stores `result`, `error_code`, `error_message` or `executed_at`: they are read from its execution, with the same values as before, and `execution_id` is now set for inline approvals too, because an approved operation that runs inline writes one `done` execution in the approval's own unit (with `action_execution.created` and `action_execution.completed` events, readable through `action_executions.get` and `.list`). The `action_requests` list no longer takes `error_code`, `error_message` or `executed_at` filters (filter executions, or the request's `status`), and an `action_request.*` event's `after` no longer carries the four outcome fields: the outcome is in the execution's own event. Existing installs are reinstalled, not upgraded (the CRM genesis changed in place).
