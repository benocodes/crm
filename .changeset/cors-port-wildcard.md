---
'@vibase/server-d1': patch
---

`CORS_ALLOWED_ORIGINS` and `AUTH_TRUSTED_ORIGINS` accept `*` as the whole port of an origin entry (`http://localhost:*`, `https://app.example.com:*`, `https://*.example.com:*`), matching any explicit port. `CORS_ALLOWED_ORIGINS` also takes `http://127.0.0.1:*`; `AUTH_TRUSTED_ORIGINS` keeps its https-or-localhost rule and refuses it with its message.
