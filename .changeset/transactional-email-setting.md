---
'@vibase/server-d1': minor
---

New instance setting: `"transactional_email": { "from": "invites@example.com" }` in `vibase.json` (Better Auth only) turns on invitation and password-reset email. With it, every deploy gives the Worker the `EMAIL` send-email binding and `AUTH_EMAIL_FROM`; without it nothing changes. `init` asks for the sender (blank: off) and takes `--transactional-email-from <address>`; `init --worker` records a live Worker's sender, and `init --from` keeps it. `setup` prints the no-email statement only when the setting is absent, with a line saying how to turn email on. The sender's domain must be onboarded in Cloudflare Email Service. `vars.AUTH_EMAIL_FROM` in `vibase.json` is now refused: use `transactional_email.from`.
