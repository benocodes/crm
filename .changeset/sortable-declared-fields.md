---
'@vibase/server-d1': minor
---

Every field you declare in the schema file, except a reference, can now be sorted on: custom objects take `sort` and `order` on their lists, and the extension fields of contacts, companies, deals and tasks join those lists' sorts. Booleans sort `false` before `true`. `schema.get` reports each sort's cost: a sort is indexed only when the field says `indexed: true`.
