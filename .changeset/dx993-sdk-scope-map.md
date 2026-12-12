---
'@vibase/sdk': minor
---

The generated operation map carries each operation's `scope` (and `also_scope`), read from the document's `x-vibase-scope`; `OperationShape` gains both as optional, so a map generated earlier still compiles. `All` and `Propose` are exported as types. The runtime operation table is unchanged.
