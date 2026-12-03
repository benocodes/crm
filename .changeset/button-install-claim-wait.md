---
'@vibase/server-d1': patch
---

`vibase-server button-install` waits for `/auth/claim` to answer a claim state, as it does for `/health`, instead of failing a first install on one early 500.
