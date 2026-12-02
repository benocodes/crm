---
'@vibase/server-d1': minor
---

The CRM database's tables no longer carry an `organization_id` column: only the `deployment` marker has one, and nothing references `organizations` but its own key onto the marker. Reads and writes stop naming the column, `schema.get` stops listing it, custom-object tables are created without it, and the five `idx_action_{requests,executions}_organization_*` indexes are renamed `idx_<table>_<rest>`. The D1 binding's organisation check is the one tenancy guard left. The genesis changed in place: an earlier install is reinstalled, not upgraded.
