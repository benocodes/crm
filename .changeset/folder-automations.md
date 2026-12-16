---
'@vibase/server-d1': minor
---

An automation can be a folder. `automations/<name>.ts` or `automations/<name>/index.ts` is an automation (the folder's other files are its own modules); a folder starting with `_` is shared code, whatever it holds, and `vibase gen types --out automations/_generated` is the place for the generated map. A folder with neither an `index.ts` nor a leading `_`, `<name>.ts` beside `<name>/`, and a `_x.ts` file directly in `automations/` are refused before anything is built, and an automation that imports another automation's files is refused, naming both paths. The deploy plans a list of automations Workers (today one, `vb-automations-<env>`), records each automation's own digest in the new plain var `VIBASE_AUTOMATION_DIGESTS`, and its plan line names the automations added, changed or dropped. The webhook sender looks the automations binding up by automation name.
