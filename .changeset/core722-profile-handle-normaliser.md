---
'@vibase/server-d1': patch
---

No behaviour change. Internal groundwork for public profile identities: the profile handle normaliser is added but no operation uses it yet, and the identity schemas now read one list of kinds (still `email` and `phone`).
