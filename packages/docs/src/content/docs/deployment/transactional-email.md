---
title: Send invitations and password resets by email
description: Set up Cloudflare Email Service so your instance emails its own invitations and password reset links.
---

Vibase sends two messages of its own:

- **Invitations.** When an owner invites a person or an agent, Vibase emails the link to the invited address.
- **Password resets.** A person who forgets their password chooses **Forgot password?** on the sign-in page and gets a reset link by email.

They go out through [Cloudflare Email Service](https://developers.cloudflare.com/email-service/), from one sender address you choose, such as `invites@example.com`. Vibase sends them under the name "Vibase". This is separate from [Gmail](/guides/gmail/), which brings your team's own mail into the CRM.

Transactional email works with the built-in sign-in (Better Auth) only. On an instance that uses [Clerk](/deployment/clerk/), Clerk sends its own mail and this page does not apply.

## What happens while email is off

Email is off on a new instance, and the instance works without it:

- Creating an invitation returns its link, and you send it to the person yourself.
- There is no self-service password reset. The sign-in page tells people to ask an owner. An owner gives a member a reset link (`vibase users issue-reset-link --user-id <id>`), and an owner who is locked out gets one from [`vibase-server owner-reset`](/deployment/recover-owner/).

## Before you start

You need three things in Cloudflare. Vibase checks the last one, but it never sets any of them up for you.

1. **The Workers Paid plan** on the account that runs the instance. On the Free plan, Email Service delivers only to destination addresses you have verified in Cloudflare, so invitations to anyone else fail. Workers Paid includes 3,000 messages a month; see Cloudflare's [pricing](https://developers.cloudflare.com/email-service/platform/pricing/).
2. **A sender domain on the same Cloudflare account.** The domain of the sender address (for `invites@example.com`, `example.com`) must be a zone on that account. A subdomain such as `mail.example.com` works as well and keeps this mail apart from your main domain's.
3. **The domain onboarded in Email Service.** Do it in the Cloudflare dashboard (**Compute** > **Email Service** > **Email Sending** > **Onboard Domain**) or from a terminal:

   ```bash
   npx wrangler email sending enable example.com
   ```

   Onboarding adds DNS records on `cf-bounce.example.com` (MX, SPF and DKIM). If the domain has no DMARC record, it also adds a `_dmarc` record with `p=reject`. That record tells other mail servers to reject mail from your domain that fails DMARC. If anything else sends mail as this domain (your mailboxes, a newsletter tool), check that it passes DMARC first, or onboard a subdomain that nothing else uses.

## Turn it on

The setting is one key in the instance folder's `vibase.json`:

```json
"transactional_email": { "from": "invites@example.com" }
```

The address must be a plain address (no display name) on the onboarded domain.

### A new instance

`init` asks for it after the owner email:

> Sender address for invitations and password resets (blank: email off; the domain must be onboarded in Cloudflare Email Service)

Enter the address, or pass it as a flag:

```bash
npx @vibase/server-d1 init --transactional-email-from invites@example.com
```

Leave it blank to keep email off; you can turn it on later. `init` refuses the flag unless the instance uses Better Auth. Then run `setup` as usual ([Deploy with the CLI](/deployment/self-hosting/)). Setup deploys the Worker with email on and prints the [email line](#check-it).

### An existing instance

In the instance folder, add the key to `vibase.json` and deploy:

```bash
npx vibase-server redeploy
```

`redeploy` deploys the same version again, now with email on. Email is on as soon as the deploy finishes.

### An instance installed with the Deploy to Cloudflare button

Commit the setting to the repository. Add a file named `vibase.json` with only this key and push:

```json
{ "transactional_email": { "from": "invites@example.com" } }
```

The next build deploys the Worker with email on. No other key is allowed in that file (a repository made from the template gets every other value from `wrangler.jsonc` and the account), and the build never writes it. To make the change from a clone instead, run `npx vibase-server deploy` there; see [Install with the Deploy to Cloudflare button](/deployment/deploy-button/#work-from-a-clone).

### What the deploy does

From that one key, every deploy (`setup`, `deploy`, `redeploy`, `upgrade`, `change-host`) gives the Worker two things: a send-email binding named `EMAIL`, and the variable `AUTH_EMAIL_FROM` set to the address. Do not add either one yourself:

- `vibase.json` refuses `vars.AUTH_EMAIL_FROM`; use `transactional_email.from`.
- The binding is Vibase's, so `wrangler.overrides.jsonc` cannot set it.
- A change made in the Cloudflare dashboard does not last: every deploy sets both from `vibase.json` again, and reports a changed variable before it does.

Attaching a Worker that already sends email (`init --worker`) records its sender in `vibase.json`, so the next deploy keeps email on.

## Check it

`npx vibase-server status` prints an email line, and so does `setup`:

| Line | Meaning |
| --- | --- |
| `email: off` | `vibase.json` has no sender. Setup also prints how to turn email on. |
| `email: <from>: ready` | The sender's domain is onboarded in Email Service and enabled. |
| `email: <from>: not onboarded; …` | The domain is not a zone on this account, is not onboarded, or is disabled. The rest of the line says how to onboard it. |
| `email: <from>: cannot check (<reason>)` | The API token may not read the domain, or Cloudflare did not answer. Email may still work. |

`status` may add one more line about the live Worker:

| Line | Meaning |
| --- | --- |
| `email: not deployed yet (run vibase-server redeploy)` | `vibase.json` and the live Worker disagree about whether email is on: you changed the setting and have not deployed it. |
| `email: deployment not checked (<url> <reason>)` | `status` could not read the instance's `/.well-known/vibase`, so it could not compare. |

None of these lines fails a command: setup deploys either way. The check only reads from Cloudflare and sends no mail, so `ready` tells you nothing about your plan or about delivery. To test delivery, invite yourself at a second address (below).

**The token permissions for the check.** For a `ready` or `not onboarded` answer, the Cloudflare API token in the instance's secrets file needs two permissions on the sender's zone: **Zone** > **Zone** > **Read** and **Zone** > **Email Sending** > **Read**. They are optional: without them the line says `cannot check` and names the missing permission, and everything else works.

## What changes when email is on

**Invitations.** `invitations.create` emails the link to the invited address, and its answer no longer contains the link. To get the link back instead, as before, ask for it:

```bash
vibase invitations create --email someone@example.com --delivery link
```

(`delivery: "link"` on REST and MCP.) When a person accepts an emailed invitation, their address counts as verified. While email is off, `delivery: "email"` is refused with `501 email_not_configured`.

**Password resets.** The sign-in page shows **Forgot password?**. A person enters their address and gets a reset link, valid for one hour. The page answers the same for an address Vibase does not know, and it allows at most 5 requests an hour from one IP address. A completed reset signs the person out everywhere. Reset links an owner issues (`issue-reset-link`, `owner-reset`) are still shown to the owner, never emailed.

Apps can tell whether reset by email is available: the instance's `/.well-known/vibase` document has `auth.self_service_reset: true`.

## Change the sender or turn email off

- **Change the address:** edit `transactional_email.from` in `vibase.json` and run `npx vibase-server redeploy`. A new domain must be onboarded first.
- **Turn email off:** remove the `transactional_email` key and run `npx vibase-server redeploy`. Invitations return links again and **Forgot password?** disappears.

## Troubleshooting

**An invitation fails with `502 email_send_failed`.** Cloudflare refused the message, and Vibase revoked the invitation it had just created. Common causes: the domain is not onboarded (run `vibase-server status`), or the account is on the Free plan and the recipient is not a verified address. Create the invitation again with `--delivery link` and send the link yourself while you fix it.

**A person never gets the reset email.** Vibase answers the request the same whether it sent a message or not, so the sign-in page cannot tell you. Check that their address is the one they signed up with, look in their spam folder, and check the Worker's logs: a failed send logs one line with the event name and an error code. As an owner, you can always give them a link with `vibase users issue-reset-link`.

**`status` says `not deployed yet`.** Run `npx vibase-server redeploy` in the instance folder.

**Mail from your domain started bouncing after onboarding.** Onboarding added a `_dmarc` record with `p=reject` because the domain had none. Fix the other sender's SPF or DKIM so it passes DMARC, or change the policy on that record in your DNS.
