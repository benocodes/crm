---
'@vibase/server-d1': patch
---

The workspace app, the sign-in pages and their asset files now tell search engines to stay out: every static answer carries `X-Robots-Tag: noindex, nofollow`, and both page shells carry a `robots` meta tag.
