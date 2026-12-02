---
'@vibase/server-d1': minor
---

The CRM database's keys and indexes no longer name `organization_id`: every composite key `(organization_id, x) -> t (organization_id, id)` is a plain key `(x) -> t (id)` (`interactions_message_fk` is `(message_id, thread_id) -> messages (id, thread_id)`), the `(organization_id, id)` unique indexes are gone, every other index lost its leading `organization_id` (`idx_<table>_organization_id_<rest>` is renamed `idx_<table>_<rest>`), `memberships` keeps one live row per user by `(user_id) WHERE deleted_at IS NULL`, and custom-object and extension-field indexes follow. The `organization_id` column itself stays for now. The genesis changed in place: an earlier install is reinstalled, not upgraded.
