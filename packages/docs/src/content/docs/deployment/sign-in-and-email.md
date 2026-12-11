---
title: Google sign-in and email
description: Turn on Sign in with Google and connect Gmail; where transactional email is set up.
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

## Google Calendar

The same Google client reads [calendar meetings](/guides/calendar/) from connected accounts. In its Google Cloud project, once:

1. Enable the **Google Calendar API** (`gcloud services enable calendar-json.googleapis.com`).
2. Add the scope `https://www.googleapis.com/auth/calendar.events.readonly` to the OAuth consent screen. It is a *sensitive* scope: an app in *Testing* mode works for its listed test users.

There is nothing to set on the instance. Accounts connected from then on are asked for calendar access; reconnect one connected earlier from its **Settings** on **Connected accounts**. Without step 1 the account's settings say the API is not enabled, and Vibase tries again every hour.

## Transactional email

Vibase can email its own invitations and password reset links through Cloudflare Email Service, from a sender address you set in `vibase.json`. It is off until you set one, and setup says what that means:

> Email is not configured: there is no self-service password reset. A member who forgets their password gets a reset link from an owner; an owner gets one from `vibase-server owner-reset` (needs this instance's Cloudflare credentials). Invitation links are printed for you to send.

To turn it on, see [Send invitations and password resets by email](/deployment/transactional-email/).
