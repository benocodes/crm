---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Deals have a main company, and contacts and companies have an owner. `deals.company_id` is the deal's customer (set on create or update, `null` clears it; further companies stay associations); `contacts.owner_id` and `companies.owner_id` name the user or agent responsible and grant no access. All three are filters of their lists. Deleting a company now unlinks its deals as it does its contacts (one `deal.updated` each).

**Breaking: the deals filter that meant "linked to this company by an association" is now `linked_company_id` (CLI `--linked-company-id`).** `company_id` on `deals.list` and `deals.aggregate` now filters the new column.

The genesis schema changed in place: existing installs must be reinstalled, not upgraded.
