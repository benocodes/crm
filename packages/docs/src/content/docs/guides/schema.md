---
title: Custom objects and fields
description: Declare your own objects and add fields to contacts, companies, deals and tasks in one JSON file, deploy it with a git push, and where the file lives.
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
- `taggable: true` (on a `define` object only, default false) lets a record of the object be put on a tag: link it with `associations create` like a contact, filter its list and aggregate with `tag_id` and `tag`, and `schema.get` says `taggable: true` for the table. Without it, linking a tag to the object is refused (`400 validation_error`) and the list has neither filter. Turning it off deletes nothing: the existing tag links are kept, the API stops showing them (`associations list` and `get`, `include=associations`), and turning it on again shows them again. Deleting a tag or a record still removes its links, hidden ones too. The flag takes effect when the deployed Worker serves the file; the plan prints no line for it, because it changes no table.
- Merging two contacts re-points references to the merged contact at the survivor.

Every field except a reference is also a sort of its list, in `define` and `extend` alike (`?sort=score__c&order=desc`): text, an enum (by its stored value), integer, timestamp and boolean (`false` before `true`), with empty values lowest (first ascending, last descending). A reference is not sortable. `indexed: true` makes the sort cheap: `schema.get` reports each sort's `indexed`, and a sort on a field without the flag reads and sorts every live row, so declare it on a field you sort on often. A field that is no longer in the file is no longer a sort.

### What does not belong here

A channel identifier is an **identity**, not an extension field. An email address, a phone number or a public profile (LinkedIn, X, GitHub, Instagram, Facebook or TikTok) goes in `identities`, so lookups, resolve and merge work on it. See [public profiles](/concepts/contacts-and-identities/#public-profiles). A direct-message id from a messaging platform has no identity kind yet.

## Deploy it

If your instance is connected to a git repository (one installed with the [Deploy to Cloudflare button](/deployment/deploy-button/)), commit `vibase.schema.json` and push: the build applies the file and deploys the Worker with it. Otherwise see [Deploy with the CLI](#deploy-with-the-cli) below.

```bash
git add vibase.schema.json && git commit -m "schema: add projects"
git push
```

The build prints a plan, applies it and ends; a refusal stops it before anything changes, and the build log says why. To read the plan before you push, run `npx vibase-server deploy --dry-run` in a clone: it changes nothing.

The plan lists what would be created, added (`add: contacts.tier__c`), indexed (`index:`), unindexed (`unindex:`, the indexes dropped because a field lost `indexed` or `unique`), rebuilt (`rebuild:`, see [Changing a field](#changing-a-field)) and dropped (`drop:`, with what goes: see [Removing an object or a field](#removing-an-object-or-a-field)), with the statements. A refusal (a changed kind or target, a field made required over rows that hold no value and no `default`, a unique field that live rows already violate, an object or field the file no longer declares and does not drop) exits 2 with nothing changed. A real run applies the file's tables to the database after the core migrations, uploads the Worker with the file attached and verifies it. If the apply fails the run exits 3 at the step `apply`, and a rerun (push again, or run the command again) plans what is left.

### Deploy with the CLI

With no git build, a schema change ships from the instance folder (an instance that is already deployed but has no folder yet: [attach it](/deployment/attach/), passing this file as `--schema`). Review the plan first:

```bash
npx vibase-server redeploy --dry-run
npx vibase-server redeploy
```

`deploy` does the same when the folder's file changed. Use `redeploy`, not `upgrade`, when the version number has not changed. `upgrade` has no `--schema` flag: it attaches the folder's file.

## Changing a field

Edit the field in the file and deploy it (push, or redeploy): the plan says what it does to the table. This is what a deploy changes on a `define` object, and what it refuses:

| You change | What the deploy does |
|---|---|
| a field's `required` (off, or on) | rebuilds the table (below) |
| a field's `default` (added, changed or removed) | rebuilds the table (below) |
| a field's `unique` (removed) | drops the unique index, no rebuild |
| a field's `unique` (added) | creates the unique index, refused if live rows already repeat a value (`unique_violation`) |
| `indexed` (added or removed) | creates or drops the index, no rebuild |
| a field dropped, a reference field included | listed under `drop`, see [Removing an object or a field](#removing-an-object-or-a-field) |
| a field's kind, or a reference's target | refused (`kind_changed`, `target_changed`): add a new field, copy the values with ordinary updates, then drop the old one |
| a field's name | there is no rename: add the field under the new name, copy the values, then drop the old one, over two deploys |

A **rebuild** is how SQLite changes a column's `NOT NULL` or `DEFAULT`: the table is copied aside, made again from the file, and the rows are copied back by column name, in one run and one rebuild per table however many fields changed. Ids, creators, timestamps, the property bag and soft-deleted rows all come back unchanged, and the new table is the one a fresh deploy would create. `--dry-run` shows each rebuild before anything is written: `rebuild: campaign__c (4 rows): name required -> optional`. No events are written for a rebuild.

- **Making a field required** counts the rows that hold no value, soft-deleted ones included (a rebuilt `NOT NULL` binds them all, and a deleted row cannot be edited). With no `default`, rows that hold none refuse the run (`required_violation`, naming the field and the count, nothing changed). With a `default`, the copy fills them and the plan says how many: `fill: campaign__c.name (2 rows get default 'untitled')`.
- **A table with many rows** is copied twice in one statement list. About 100,000 rows take around a second; a rebuild of millions of rows may meet D1's limits, so read the row count in the plan first.
- **A failed apply changes nothing.** The whole apply is one atomic unit, so a run that fails at the step `apply` (exit 3) leaves the tables as they were, and a rerun plans it again. As a safety net, a table named `<object>__hold` found at plan time, however it got there, is an interrupted rebuild. The plan finishes it first (`resume:`): it makes the table if it is missing, copies back the rows it lacks and drops the hold. A hold that the file does not declare an object for is kept and refused (`interrupted_rebuild`), because it may hold the only copy.
- **Built-in tables are never rebuilt.** On `contacts`, `companies`, `deals` and `tasks`, a `__c` field keeps its refusals for `required` and `default` changes (`required_to_optional`, `optional_to_required`, `default_changed`); removing `unique` and dropping a field, a reference included, work as above.

## Removing an object or a field

Nothing is removed by leaving it out of the file. A live `__c` object, a custom field or an extension field that the file neither declares nor lists under `drop` is refused (`removed_without_drop`, exit 2, nothing changed), whether you removed it by hand, an old build left it archived, or the file was cut by mistake. The message says the fix: declare it again to keep it, or list it under `drop` to delete it and its data.

`drop` is the last section of the file. `objects` lists custom objects by key; `fields` is keyed by a custom object (its field names as `define` writes them) or by `contacts`, `companies`, `deals` or `tasks` (their `__c` field names):

```json
{
  "version": 1,
  "define": { "projects__c": { "fields": { "name": { "kind": "text" } } } },
  "drop": {
    "objects": ["pilots__c"],
    "fields": { "projects__c": ["legacy_code"], "contacts": ["tier__c"] }
  }
}
```

- **A drop is immediate and final.** The table and its rows, or the column and its values, are deleted when the run ends. There is no recycle bin and no restore, so keep a backup of anything you may want back. Dropping an object also deletes every association row that names it, tag links included. Events already written about the dropped records stay, and the drop itself writes none (no `contact.updated`, no `association.deleted`).
- **The plan counts what goes.** `--dry-run` and the real run print one line per live name, read before anything is written: `drop: pilots__c (40 rows, 3 association rows)` (rows include soft-deleted ones) and `drop: contacts.tier__c (12 values)` (rows with a value; empty values are not counted). A name that is not live prints nothing, so a `drop` entry may stay in the file after it ran and on a new instance. Read these lines before you push: they are the only confirmation.
- **A reference field drops like any other field** (its index goes first, then the column; the other references stay enforced). One drop is refused: an object that a field the file still declares references (`drop_referenced`). List that field under `drop.fields` in the same run, or keep the target. A `__c` reference field on `contacts`, `companies`, `deals` or `tasks` that stays makes its target undroppable.
- **A name is either declared or dropped.** `drop_declared` refuses both at once, or a field of an object that is itself dropped (its fields go with it). `drop_unknown_object` refuses a key that is not a `__c` object (or, under `fields`, not one of the four built-ins), and `drop_not_custom` a built-in field without `__c`: built-in fields and tables are never dropped.
- **Columns count until the drop has run.** The additions run before the drops, and D1 allows 100 columns per table, so a file that drops fields to make room for new ones in the same run is refused (`column_cap`): drop first, add in a later run.
- **After this release,** an instance that holds a table or column archived by an earlier build is refused on its next run until the file declares it or drops it. Add the one line.
- Agents' stored scopes, webhook subscriptions to the object's event types and stored events are not touched by a drop: a dropped object's scope grants nothing, since the object no longer exists.

## Where the file lives

The file is `vibase.schema.json` at the root of the repository the button made, or in the instance folder beside `vibase.json`. A push deploys the repository's copy. `deploy`, `redeploy`, `upgrade`, `status` and `change-host` read it from there: the instance folder is the nearest `vibase.json` in the folder you run the command in or above it. Keep the file in version control with the rest of the folder.

- **No `--schema` flag is needed.** A push, `deploy`, `redeploy` and `upgrade` attach the file in the repository or folder. A missing file reads as the empty declaration.
- **`redeploy --schema <path>`** attaches another file for that one run only and records nothing. Its success message says the folder's file differs: update it, or the next run applies the folder's file again.
- **A run with no file** is refused (exit 2) while the live Worker carries one, so a deploy never drops your objects by accident. Put the file in the folder. A file with an empty `define` and no `extend` (`{"version":1,"define":{}}`) detaches the objects from the Worker on purpose, but it must also list each live object and field under `drop`: otherwise the run is refused (`removed_without_drop`), because the tables are never deleted by omission.
- `vibase-server status` prints the live file's SHA-256 digest and its object names, and what the folder's file holds. The live Worker does not hand the file back, so the folder's copy is the one to keep.

`/health.schema` reports the attached file's SHA-256 digest only (`null` when the file declares and extends nothing): `/health` needs no sign-in, so it names no object or field. Signed in, `schema.get` (`vibase schema get`) lists the objects and fields the instance serves. A Worker that cannot load its file answers every route but `/health` with `503 schema_invalid`.

## Not available yet

- **A typed notation.** The file is JSON by design: there are no `defineObject` or `extendObject` calls, and nothing is executed. A helper that emits this same JSON is a possible addition.
- **More identity kinds**, such as direct-message ids or other platforms. The kinds are fixed; a schema file cannot declare one.
