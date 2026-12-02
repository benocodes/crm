---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

A file is linked to a contact or a company through an association, like any other link: `contact_files` and `company_files` are gone, with their routes (`/api/v1/contact-files`, `/api/v1/company-files`), MCP tools, CLI commands, `contact_file.*` and `company_file.*` events and `contact_files:*` and `company_files:*` scopes. Create the link with `associations.create` (a `files` end and a `contacts` or `companies` end); deleting a contact or a company tombstones its file links, and merging contacts carries them. The database also has a `record_links` view that reads any link from either side. The CRM genesis changed: earlier installs are reinstalled, not upgraded.
