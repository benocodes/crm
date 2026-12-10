---
title: Custom objects and fields
description: Declare your own objects and add fields to contacts, companies, deals and tasks in one JSON file, deploy it with redeploy, and where the file lives.
---

An instance can carry more than the built-in tables. One JSON file, the **schema file**, declares your own **custom objects** (their own tables, such as `projects__c`) and **extension fields** (your own columns on contacts, companies, deals and tasks). The Worker serves them on create, update, get, list (as filters), the MCP tools and the OpenAPI document, like any built-in field.

The file is plain data: nothing in it is executed, and it is checked against a JSON Schema before anything is read or written. The package ships that schema as `worker/vibase.schema.schema.json`; point your editor at it with `"$schema"` to get completion and validation while you write.

## The file

```json
{
  "version": 1,
  "define": {
    "projects__c": {
      "label": "Projects",
      "description": "Client projects, each linked to a company and a primary contact.",
      "taggable": true,
      "fields": {
        "name": { "kind": "text", "required": true },
        "status": { "kind": "enum", "values": ["planned", "active", "done"], "default": "planned", "indexed": true },
        "budget": { "kind": "integer" },
        "starts_at": { "kind": "timestamp", "indexed": true },
        "company": { "kind": "reference", "target": "companies" },
        "contact": { "kind": "reference", "target": "contacts" }
      }
    }
  },
  "extend": {
    "contacts": {
      "fields": {
        "tier__c": { "kind": "enum", "values": ["standard", "gold"], "default": "standard" }
      }
    },
    "companies": {
      "fields": {
        "customer_number__c": { "kind": "text", "unique": true },
        "renewal_at__c": { "kind": "timestamp" }
      }
    },
    "deals": {
      "fields": {
        "source__c": { "kind": "enum", "values": ["inbound", "outbound", "referral"] }
      }
    }
  }
}
```

- **`define`** declares new custom objects, keyed by `<key>__c`. Each object has `fields`, and optionally a `label`, a `description` and `"taggable": true`.
- **Names on each surface.** The key is stored, and named in scopes, events, MCP tools and `schema.get`, exactly as written (`session_recordings__c`). REST and the CLI spell the part before `__c` with hyphens, like every built-in (`/api/v1/session-recordings__c`, `vibase session-recordings__c list`, and a flag for a field `referral_source__c` is `--referral-source__c`); the SDK camelCases it (`vibase.sessionRecordings__c`). The `__c` suffix is never changed, and JSON fields and query parameters keep their `snake_case` name on every surface.
- **`extend`** adds fields to `contacts`, `companies`, `deals` or `tasks`, keyed `extend.<object>.fields.<name>__c`. No other built-in can be extended.
- **Field kinds:** `text`, `integer`, `boolean`, `timestamp`, `enum` (with `values`) and `reference` (with `target`: a contact, company, deal, task, principal, or a custom object of the same file). A field can also take `label`, `description`, `required`, `default`, `unique` and `indexed`.
- **Limits:** at most 256 KiB.

Rules the validation enforces, among others:

- `extend.contacts` cannot reference contacts (`reference_contacts_self`); use an association.
- A unique field on a built-in cannot also have a `default` (`unique_with_default`), because every row Vibase creates itself would take the default and a second one would collide. Use `unique` for business keys such as a customer number.
- `indexed: true` builds an index on the field, so filters on it (`country__c=NO`) stop reading every row; `schema.get` then reports that filter as indexed. It works on any kind, in `define` and `extend` alike, and refuses nothing. The cost is a slower insert and update, so at most 25 fields per object may say it (`too_many_indexes`). References and unique fields are indexed already and need no flag. Removing `indexed` drops the index and keeps the column and its values.
- `taggable: true` (on a `define` object only, default false) lets a record of the object be put on a tag: link it with `associations create` like a contact, filter its list and aggregate with `tag_id` and `tag`, and `schema.get` says `taggable: true` for the table. Without it, linking a tag to the object is refused (`400 validation_error`) and the list has neither filter. Turning it off deletes nothing: the existing tag links are kept, the API stops showing them (`associations list` and `get`, `include=associations`), and turning it on again shows them again. Deleting a tag or a record still removes its links, hidden ones too. The flag takes effect when the redeployed Worker serves the file; `redeploy --schema` prints no plan line for it, because it changes no table.
- Merging two contacts re-points references to the merged contact at the survivor.

Every field except a reference is also a sort of its list, in `define` and `extend` alike (`?sort=score__c&order=desc`): text, an enum (by its stored value), integer, timestamp and boolean (`false` before `true`), with empty values lowest (first ascending, last descending). A reference is not sortable. `indexed: true` makes the sort cheap: `schema.get` reports each sort's `indexed`, and a sort on a field without the flag reads and sorts every live row, so declare it on a field you sort on often. An archived field stops being a sort.

### What does not belong here

A channel identifier is an **identity**, not an extension field. An email address, a phone number or a public profile (LinkedIn, X, GitHub, Instagram, Facebook or TikTok) goes in `identities`, so lookups, resolve and merge work on it. See [public profiles](/concepts/contacts-and-identities/#public-profiles). A direct-message id from a messaging platform has no identity kind yet.

## Deploy it

A schema change always ships through a redeploy, run in the instance folder (an instance that is already deployed but has no folder yet: [attach it](/deployment/attach/), passing this file as `--schema`). Review the plan first:

```bash
npx vibase-server redeploy --schema ./vibase.schema.json --dry-run
npx vibase-server redeploy --schema ./vibase.schema.json
```

The plan lists what would be created, added (`add: contacts.tier__c`), indexed (`index:`), unindexed (`unindex:`, the indexes dropped because a field lost `indexed`) and archived, with the statements. A refusal (a changed kind or target, a field made required, a unique field that live rows already violate) exits 2 with nothing changed. A real run applies the file's tables to the database after the core migrations, uploads the Worker with the file attached and verifies it. If the apply fails the run exits 3 at the step `apply`, and a rerun plans what is left.

Use `redeploy`, not `upgrade`, when the version number has not changed. `upgrade` has no `--schema` flag: it attaches the folder's file.

A field removed from the file **archives** its column: the column stays, the field is no longer served, and nothing is dropped.

## Where the file lives

The file is `vibase.schema.json` in the instance folder, beside `vibase.json`. `redeploy`, `upgrade`, `status` and `change-host` read it from there: the instance folder is the nearest `vibase.json` in the folder you run the command in or above it. Keep the file in version control with the rest of the folder.

- **No `--schema` flag is needed.** `redeploy` and `upgrade` attach the folder's file. A missing file reads as the empty declaration.
- **`redeploy --schema <path>`** attaches another file for that one run only and records nothing. Its success message says the folder's file differs: update it, or the next run applies the folder's file again.
- **A run with no file** is refused (exit 2) while the live Worker carries one, so a redeploy never drops your objects by accident. Put the file in the folder, or a file with an empty `define` and no `extend` (`{"version":1,"define":{}}`) to drop them on purpose; the tables are kept and reported as archived, never deleted.
- `vibase-server status` prints the live file's SHA-256 digest and its object names, and what the folder's file holds. The live Worker does not hand the file back, so the folder's copy is the one to keep.

`/health.schema` reports the attached file's digest and object names, and the extension fields as `fields` (sorted `<object>.<name>__c`). A Worker that cannot load its file answers every route but `/health` with `503 schema_invalid`.

## Not available yet

- **A typed notation.** The file is JSON by design: there are no `defineObject` or `extendObject` calls, and nothing is executed. A helper that emits this same JSON is a possible addition.
- **More identity kinds**, such as direct-message ids or other platforms. The kinds are fixed; a schema file cannot declare one.
