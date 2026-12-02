---
'@vibase/server-d1': minor
---

Both genesis files now list every table's columns in one order (the key, the table's own columns, then `additional_props`, `created_by`, `created_at`, `updated_at`, `updated_by`, `deleted_at`; checks, foreign keys, uniques after the columns) and group the tables by domain, each after the tables it references. Nothing else in the schema changed; `schema.get` shows the new column and table order. Genesis is edited in place, so an instance installed earlier is reinstalled, not upgraded.
