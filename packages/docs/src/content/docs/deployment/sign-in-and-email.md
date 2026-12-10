---
title: Google sign-in and email
description: Turn on Sign in with Google, connect Gmail, and send invitations and password resets by email.
---

## Sign in with Google (optional)

Google sign-in is off until the Worker has a Google OAuth client. Put both `AUTH_GOOGLE_CLIENT_ID` and `AUTH_GOOGLE_CLIENT_SECRET` in the secrets file before you run setup (both or neither: setup refuses half a pair), and setup puts them on the Worker. This is an install-time step: once the instance has an owner, setup refuses and there is no command to add the pair later. When Google is on, the closing output lists one manual item that no program can do for you: add the redirect URI `https://<your host>/auth/callback/google` to that Google OAuth client. Google accepts the sign-in only after you do. A Google account joins the workspace only through an invitation sent to its verified email.

## Gmail

Gmail is off until Vibase has a Google OAuth client. The client is a *Web application* client with one authorised redirect URI: `https://<your host>/oauth/callback/google`. The server package's [Google Cloud setup for Gmail](https://github.com/benocodes/crm/blob/main/packages/server-d1/DEVELOPMENT.md#google-cloud-setup-for-gmail-user-run) covers the Google Cloud project, the consent screen and Pub/Sub for live push.

**Set it up in the app.** Sign in as the owner and open **Connected accounts** (`https://<your host>/app/accounts`). On the **Channels** card choose **Add**, then **Set up** beside Gmail, and enter the client ID and client secret, and the three push values if you want live push. The page shows the redirect URI to add at Google. A change takes effect within a minute, with no deploy. Later, **Edit** and **Remove** are on the Gmail row of the **Channels** card. Then connect a mailbox under **Your accounts**. This needs a signed-in owner, so an `--auth none` instance sets Gmail at install only, through the deployment.

An instance installed with the [Deploy to Cloudflare button](/deployment/deploy-button/) has no Google client at install: use the app, as above.

**Set it up at install.** If the secrets file holds the Google client when you run `vibase-server setup`, setup puts the values on the Worker; setup accepts a re-run only before there is an owner or a custom schema, so this is the one time on `--auth none`. The deployment then sets Gmail: the app shows the values read-only, and what the app saved earlier is ignored.

**Move from the deployment to the app.** There is no command for this. The deployment sets Gmail while any of `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GMAIL_TOPIC_NAME`, `GMAIL_PUSH_SUBSCRIPTION` or `GMAIL_PUSH_SERVICE_ACCOUNT` is set on the Worker, so clear all five:

1. Note the values, and remove these five lines from the secrets file, so nothing puts them back.
2. Remove the same names from `vars` in the settings file (`<name>.json`).
3. Delete the Worker secret `GOOGLE_CLIENT_SECRET` (Cloudflare dashboard, the Worker's **Settings**, **Variables and Secrets**).
4. Run `vibase-server redeploy`, which deploys without the removed variables.
5. Enter the values on **Connected accounts**: on the **Channels** card choose **Add**, then **Set up** beside Gmail.

Gmail is off between steps 3 and 5. Connected mailboxes resume when you enter the same client; with a different client, each one has to be reconnected. Do not delete or change `CREDENTIALS_KEY` or `OAUTH_STATE_SECRET`: they are not Gmail settings.

**The instance keys.** Setting Gmail in the app needs two Worker secrets, `CREDENTIALS_KEY` (encrypts stored credentials) and `OAUTH_STATE_SECRET` (signs the connect flow). `init`, `setup` (at install) and [`upgrade`](/deployment/upgrade/#instance-keys) provide them on every instance, with or without Gmail. If the page says one is missing, run `vibase-server upgrade`.

## Transactional email

Vibase sends two messages of its own: an invitation, and the password reset link a person asks for on the sign-in page. It sends them through [Cloudflare Email Service](https://developers.cloudflare.com/email-service/), from one address you choose. This is separate from Gmail, which is for the mail your team reads and writes. It applies to the built-in Better Auth sign-in; on [Clerk](/deployment/clerk/), Clerk sends its own mail.

Email is off until the instance has a sender, and an instance without one works. Setup says what that means:

> Email is not configured: there is no self-service password reset. A member who forgets their password gets a reset link from an owner; an owner gets one from `vibase-server owner-reset` (needs this instance's Cloudflare credentials). Invitation links are printed for you to send.

### Before you turn it on

- **The Workers Paid plan**, to send to any address. On the Free plan Cloudflare delivers only to destination addresses you have verified.
- **The sender's domain is a zone on the same Cloudflare account** as the instance.
- **The domain is onboarded in Email Service.** In the Cloudflare dashboard: **Compute**, **Email Service**, **Email Sending**, **Onboard Domain**; or run `npx wrangler email sending enable example.com`. Onboarding adds DNS records on `cf-bounce.example.com`, and, if the domain has no DMARC record, a `_dmarc` record with `p=reject`. That asks other mail servers to reject mail from your domain that fails DMARC, so check that whatever else sends as your domain passes it. Vibase never onboards a domain or changes DNS for you.

### Turn it on

A new instance: `init` asks for the sender address (or takes `--transactional-email-from <address>`); leave it blank to keep email off. An existing one: add this to `vibase.json`,

```json
"transactional_email": { "from": "invites@example.com" }
```

and deploy it from the instance folder:

```bash
npx vibase-server redeploy
```

That one key is the whole setting: the deploy gives the Worker the `EMAIL` send-email binding and the `AUTH_EMAIL_FROM` variable, so set neither by hand. To change the address, edit it and redeploy; to turn email off, remove the key and redeploy. An instance installed with the Deploy to Cloudflare button needs a folder first: see [Turn on email](/deployment/deploy-button/#turn-on-email).

### Check it

`npx vibase-server status` prints one email line, and so does `setup` when the instance has a sender:

| Line | Meaning |
| --- | --- |
| `email: off` | `vibase.json` has no sender. |
| `email: <from>: ready` | The sender's domain is onboarded and enabled. |
| `email: <from>: not onboarded` | It is not. The line says how to onboard it. |
| `email: <from>: cannot check (<reason>)` | The API token may not read it, or Cloudflare did not answer. Email may still work. |

`status` adds `email: not deployed yet (run vibase-server redeploy)` when `vibase.json` and the live instance disagree about whether email is on. None of these fails a command: setup deploys either way. The check reads two things from Cloudflare and sends nothing, so `ready` says nothing about your plan or about delivery. If a message cannot be sent, the invitation call fails with `email_send_failed`; create the invitation with `delivery: "link"` to get a link you can send yourself.

For the check, the Cloudflare API token needs two permissions on the sender's zone: **Zone Read** and **Email Sending Read**. They are optional: without them the line says `cannot check` and everything else works.
