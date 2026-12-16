---
'@vibase/automation': patch
---

The shared automations Worker's router writes one line per request that starts with `[automation:<name>]` (an unknown name is tagged `[automations]`; failures go to `console.error`; no line carries the body), and the errors the client raises (an unregistered declaration, a missing key secret, a mapped 4xx answer) start with the same tag.
