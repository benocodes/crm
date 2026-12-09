---
'@vibase/cli': minor
---

`vibase` run inside an instance folder (a folder with a `vibase.json`, or below one) now talks to that folder's instance with no `--server`, under the machine's login for it: `--server`, `VIBASE_SERVER` and an explicit profile still win, and the folder beats the default profile. `vibase login` and `vibase logout` there act on that instance, and a `vibase.json` that is invalid or not set up yet is refused with its path. Nothing is written into the folder.
