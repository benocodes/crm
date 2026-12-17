---
name: vibase-schema
description: Design and change a Vibase instance's schema file (vibase.schema.json) - extension fields on contacts, companies, deals and tasks, and custom objects of your own - and ship it with a git push (or vibase-server redeploy without git). Covers deciding between a field, a custom object, an identity, a tag and the additional_props bag, naming, object options (taggable), field kinds and options (required, default, unique, indexed), which changes a redeploy refuses, and checking the result with schema get. Use when asked to add a field or an object to the CRM, to model something the built-ins do not hold, or to edit vibase.schema.json.
---

# Change a Vibase schema

An instance's own tables and fields live in one JSON file, `vibase.schema.json`, in the instance folder beside
`vibase.json`. **`define`** declares custom objects (their own tables, such as `projects__c`); **`extend`** adds
fields to `contacts`, `companies`, `deals` or `tasks`. Nothing in the file is executed. The Worker serves what it
declares on REST, MCP, the CLI, the SDK and `schema get`, like any built-in.

The guide is the source of truth for the format and the plan: https://docs.vibase.ai/guides/schema.md. Index:
https://docs.vibase.ai/llms.txt.

## Before you write anything

1. Run `vibase schema get` and read what exists: the built-in fields, the objects and `__c` fields already declared.
   Read the folder's `vibase.schema.json` too: it is the copy that gets deployed.
2. Pick the right home for the fact. Most requests do not need a new object.

| The fact is | Put it in |
|---|---|
| An email, a phone number, a LinkedIn, X, GitHub or other public profile | an **identity** (`identities create`), never a field: resolve and merge work on identities |
| One value per contact, company, deal or task (a tier, a customer number, a renewal date) | an **extension field** under `extend` |
| A thing with its own life and several per record (a project, a subscription, a campaign member) | a **custom object** under `define`, with references to the records it belongs to |
| Membership in a list | a **tag**; a custom object joins tags only if it says `taggable: true` |
| A link between two existing records | an **association**, no schema change |
| A fact you are not sure will last | the record's `additional_props` bag, no deploy; declare a field once the key proves useful |

## The file

```json
{
  "version": 1,
  "define": {
    "projects__c": {
      "label": "Projects",
      "description": "Client projects, each linked to a company.",
      "taggable": true,
      "fields": {
        "name": { "kind": "text", "required": true },
        "status": { "kind": "enum", "values": ["planned", "active", "done"], "default": "planned", "indexed": true },
        "budget": { "kind": "integer" },
        "due_at": { "kind": "timestamp", "indexed": true },
        "company": { "kind": "reference", "target": "companies" }
      }
    }
  },
  "extend": {
    "companies": {
      "fields": {
        "customer_number__c": { "kind": "text", "unique": true },
        "tier__c": { "kind": "enum", "values": ["standard", "gold"], "indexed": true }
      }
    }
  }
}
```

**It is the whole schema.** An object or field left out of the file is refused by the plan (`removed_without_drop`, exit 2,
nothing changed), never silently archived or dropped. When you add something, add it to the existing file; never write a
file holding only your change. To delete an object or field and its data, list it under `drop` (see "Removing").

## Names

- An object key is lowercase snake_case ending in `__c`, plural like every table (`projects__c`, `campaign_members__c`).
  A field inside a `define` object has no suffix (`status`). A field under `extend` ends in `__c` (`tier__c`).
- At most 40 characters before `__c`, no double underscore inside the name.
- Reserved, refused as names: the bookkeeping columns (`id`, `created_at`, `created_by`, `updated_at`, `deleted_at`,
  `additional_props`), the list and aggregate parameters (`after`, `limit`, `sort`, `order`, `q`, `tag`, `tag_id`,
  `count`, `sum`, `avg`, `min`, `max`, `group_by`, `or`, `and`, `not`, `select`) and the CLI's own flags (`data`, `all`,
  `refresh`, `profile`, `server`, `output`, `help`).
- Choose names once. Renaming means a new field or object, new scopes, and moving the values yourself.
- REST and the CLI spell an object with hyphens (`campaign-members__c`), the SDK camelCases it (`campaignMembers__c`);
  scopes, events and MCP tools keep the key as written (`campaign_members__c`).

## Object options

A `define` object takes `fields` and, optionally, `label`, `description` and `taggable`. Built-ins under `extend` take
`fields` only.

- **`taggable: true`** lets a record of the object go on a tag (`associations create`) and gives its list and aggregate
  `--tag` and `--tag-id`, like contacts. Use it when people keep lists of these records. Default false; without it,
  tagging a record of the object is refused. Turning it off hides the existing tag links and deletes nothing; turning it
  on again shows them. The redeploy plan prints no line for it, because no table changes.
- **`label` and `description`**: always write them. Agents read them in `schema get`.

## Field kinds and options

Kinds: `text`, `integer`, `boolean`, `timestamp`, `enum` (with `values`), `reference` (with `target`: `contacts`,
`companies`, `deals`, `tasks`, `principals`, or a custom object in the same file). Money is an `integer` in minor units.

| Option | Use it when | Limits |
|---|---|---|
| `required` | every record must hold a value | A new required field on an object that already has rows needs a `default`. |
| `default` | most records start with the same value | Not on a `timestamp` or a `reference`. Cannot be changed later. |
| `unique` | a business key (customer number, external id) | `text` and `integer` only. On a built-in, not together with `default`. |
| `indexed` | you filter or sort on the field often | At most 25 per object. References and unique fields are indexed already. |
| `label`, `description` | always: agents read them in `schema get` | |

How to choose:

- **`indexed: true`** costs a little on every insert and update and refuses nothing. Without it, a filter or a sort on
  the field reads every row. Put it on the fields a list is narrowed or ordered by (a status, a stage, a next date, a
  tier), not on free text.
- **Every field but a reference can be sorted on** (`--sort due_at --order desc`); `schema get` reports each sort's and
  each filter's `indexed`.
- Use an `enum` over `text` when the values are a closed set: agents read the values in `schema get`.
- `extend.contacts` cannot reference contacts: relate two people with an association.

## Changing an existing schema

Safe: adding objects and optional fields, adding enum values, adding or removing `indexed` (removing drops the index and
keeps the data), removing `unique` (drops the index), turning an object's `taggable` on or off, editing labels and
descriptions. Also safe, and rebuilding the table (the plan prints `rebuild:` with the row count): making a field
required or optional and adding, changing or removing a default, on a `define` object. Making a field required over rows
that hold no value is refused (`required_violation`, with the count) unless the field has a `default`, which fills them
(the plan prints `fill:`). Deleting anything needs a `drop` (below).

Refused by the plan, with nothing changed: changing a field's kind or a reference's target, a new required field with no
default, a new unique field whose live values repeat (the refusal names the rows), and `required` or `default` changes
on a built-in's `__c` field. There is no rename. To change a kind, a target or a name, add a new field, move the values
with ordinary updates, then drop the old one in a later deploy.

## Removing an object or a field

Only on the person's explicit say-so, because it deletes data for good (no recycle bin, no events). Keep the name's
declaration out of `define` or `extend` and list it under `drop`:

```json
"drop": { "objects": ["pilots__c"], "fields": { "projects__c": ["legacy_code"], "contacts": ["tier__c"] } }
```

`objects` are `define` keys; `fields` is keyed by a custom object (its plain field names) or `contacts`, `companies`,
`deals`, `tasks` (their `__c` names). Dropping an object also deletes its association rows, tag links included. A
reference field drops like any other field; an object a declared field still references is refused
(`drop_referenced`): list that field under `drop.fields` in the same run, or keep the target. The plan prints a `drop:` line with the counts of rows and values that go: show it to the person
before the real run. A name that is not live is nothing to do, so an entry may stay in the file.

## Ship it

Only when the person asks for the change: shipping it deploys to their Cloudflare account.

**Connected to git** (an instance installed with the Deploy to Cloudflare button, whose repository deploys on push): commit
`vibase.schema.json` and push to the default branch. The build applies the file; a refusal stops the build and changes
nothing, and the build log says why. To show the person the plan before the push, run
`npx vibase-server deploy --dry-run` in the clone (it needs their Cloudflare credentials in the environment).

```bash
git add vibase.schema.json && git commit -m "schema: <what changed>"
git push
```

**Without git** (an instance folder deployed from the command line):

```bash
npx vibase-server redeploy --dry-run   # read the plan: create, add, index, unindex, drop (with counts), and any refusal
npx vibase-server redeploy
```

Show the person the plan before the real run or the push: a `drop:` line deletes data for good. A refusal exits 2 and
changes nothing. Without a Cloudflare token the command refuses: do not look for one; ask the person to run it. Commit the
file with the rest of the folder.

After the deploy:

1. `vibase schema get` shows the new fields and objects, their filters and sorts with `indexed`, and each table's `taggable`.
2. An owner grants agents the new objects' scopes (`projects__c:read`, `projects__c:write`): a new object starts with
   no agent access.
3. An app on `@vibase/sdk` regenerates its types (`vibase gen types`): https://docs.vibase.ai/guides/sdk.md.
4. Move values out of `additional_props` into a new typed field with ordinary updates, if that is why you added it.
