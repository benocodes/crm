---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

A webhook subscription can be addressed `automation:<name>`: the sender delivers it through the instance Worker's `AUTOMATIONS` service binding (a signed `POST https://automations.vibase.invalid/<name>` with the HTTP path's headers, 10 s timeout and outcome rules) instead of a public URL. The address is accepted on `webhooks.create`, and on `webhooks.update` when it sets `url`, only for the agent whose `automation_name` equals `<name>` (otherwise `400 invalid_url`), and is checked again at send time. Two new `last_error` codes: `no_binding` (the Worker has no `AUTOMATIONS` binding) and `automation_mismatch` (the agent no longer carries that name). Nothing binds the Worker yet, so existing subscriptions are unchanged.
