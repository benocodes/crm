---
title: Gmail
description: Set Gmail up on your instance, connect a mailbox, and choose what is captured from it.
---

Connecting a Gmail mailbox brings its mail into Vibase: every thread, message and participant lands beside your contacts, companies and deals, and agents with the right permissions can send from it. With calendar access granted, the same connection also brings in the account's [Google Calendar meetings](/guides/calendar/).

There are two parts:

1. **Once per instance, an owner sets Gmail up**: a Google OAuth client in Google Cloud, entered in the app.
2. **Each person connects their own mailbox.** Someone has to be at Google's consent screen, so an agent cannot connect one.

## Set Gmail up

### 1. Create a Google OAuth client

In [Google Cloud](https://console.cloud.google.com/), create a project or pick one, then:

1. **Enable the APIs**: the Gmail API, and the Google Calendar API if you want meetings. Add the Pub/Sub API if you want live push (step 3).

   ```bash
   gcloud services enable gmail.googleapis.com calendar-json.googleapis.com pubsub.googleapis.com
   ```

2. **Configure the OAuth consent screen.** Choose *Internal* if every mailbox is in your Google Workspace: only your organisation's accounts can connect, and Google needs no verification. Choose *External* for any Google account. An *External* app in *Testing* works only for its listed test users, and their access expires after 7 days. To publish it, Google requires app verification, because the Gmail scopes are restricted.
3. **Add the scopes**: `openid`, `email`, `https://www.googleapis.com/auth/gmail.readonly`, `https://www.googleapis.com/auth/gmail.send` and, for meetings, `https://www.googleapis.com/auth/calendar.events.readonly`. Vibase needs `gmail.readonly`. `gmail.send` lets people and agents send from the mailbox.
4. **Create the OAuth client**: a *Web application* with one authorised redirect URI, exactly `https://<your host>/oauth/callback/google`. Keep its client ID and client secret.

### 2. Enter it in Vibase

Sign in as an owner and open **Connected accounts** (`https://<your host>/app/accounts`). On the **Channels** card choose **Add**, then **Set up** beside Gmail, and enter the client ID and client secret. The page shows the redirect URI to copy into Google. The change takes effect within a minute, with no deploy.

Later, **Edit** and **Remove** are on the Gmail row of the **Channels** card. Changing the client over connected mailboxes means each of them has to be reconnected.

### 3. Optional: live push

Without push, Vibase reads each mailbox every 15 minutes. With push, Gmail tells Vibase about new mail through Google Pub/Sub, and it arrives within about a minute. In the same Google Cloud project:

```bash
PROJECT_ID=<your-project-id>
HOST=<your host>
gcloud config set project "$PROJECT_ID"

# The topic Gmail publishes to, and Gmail's permission to publish
gcloud pubsub topics create gmail.watch
gcloud pubsub topics add-iam-policy-binding gmail.watch \
  --member="serviceAccount:gmail-api-push@system.gserviceaccount.com" \
  --role="roles/pubsub.publisher"

# The account Pub/Sub signs its calls to Vibase with, and the subscription
gcloud iam service-accounts create gmail-push --display-name="Vibase Gmail push"
gcloud pubsub subscriptions create gmail.push \
  --topic=gmail.watch \
  --push-endpoint="https://$HOST/inbound/gmail" \
  --push-auth-service-account="gmail-push@$PROJECT_ID.iam.gserviceaccount.com" \
  --push-auth-token-audience="https://$HOST/inbound/gmail"
```

Then, in the Gmail setup on **Connected accounts**, fill in **Push**:

| Field | Value |
| --- | --- |
| Pub/Sub topic | `projects/<project id>/topics/gmail.watch` |
| Push subscription | `projects/<project id>/subscriptions/gmail.push` |
| Push service account | `gmail-push@<project id>.iam.gserviceaccount.com` |

Mailboxes already connected switch to push within 15 minutes. An organisation policy that restricts sharing to your domain can refuse the publisher grant.

## Connect a mailbox

On **Connected accounts**, under **Your accounts**, choose **Connect Gmail** and allow access at Google. You need the `connections:write` permission. You can also start it from the command line with `vibase connections authorize --provider google`, which prints the Google URL to open.

The first read takes in the last 30 days of mail. After that, new mail arrives as described in [live push](#3-optional-live-push).

## Choose what is captured

Open the mailbox's **Settings** on **Connected accounts**. Only the person who connected the mailbox can change them.

| Setting | Default | What it does |
| --- | --- | --- |
| **Captured labels** | Inbox and Sent | The Gmail labels whose mail is captured. Drafts, spam, trash and chat are always left out. |
| **Leave out mail from group addresses** | on | Skips mail from mailing lists and group addresses. |
| **Leave out mail from personal email domains** | on | Skips mail from addresses such as `@gmail.com`. |
| **Blocked addresses and domains** | none | Mail from these is left out of this mailbox. An owner can also block senders for every mailbox (`vibase blocked-senders create`). |
| **Create contacts for** | People I send mail to | Which addresses become contacts: **People I send mail to**, **Everyone I exchange mail with**, or **Nobody**. An address that gets no contact is still recorded, and links to the contact if you add one later. |

The same settings from the command line:

```bash
vibase connections update <connection_id> --contact-creation sent_and_received --capture-labels '["INBOX","SENT","Label_1"]'
```

A change applies to mail captured from then on.

## Send from the mailbox

An agent with `messages:write` can send from a connected mailbox directly, or propose a send for approval. One with only `messages:request_approval` can only propose. A person or agent with write permission approves the proposal. See [permissions and approvals](/concepts/permissions/).

## When mail does not show up

The mailbox's row on **Connected accounts** shows when it last synced and any problem. **Sync now** reads it straight away.

- **Needs reconnect**: Google no longer accepts the connection, for example because access was removed at Google or a *Testing* app's 7 days ran out. Choose **Reconnect** on the row.
- **Nothing new and no error**: check the captured labels and the filters above.

The connection record carries the same as `status`, `last_synced_at` and `last_error_code` (`vibase connections get <connection_id>`).

## Disconnect or remove a mailbox

- **Disconnect** stops capture and forgets the mailbox's sign-in. Everything already captured stays.
- **Remove mailbox and mail** disconnects it and deletes the mail only it brought: messages, threads and attachments. Contacts, notes, deals and tasks stay. It cannot be undone, and you confirm it by typing the mailbox's address. Only the person who connected the mailbox or an owner can do it, from the app.

## Set Gmail in the deployment instead

An instance can also take the Google client from its deployment: put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (and, for push, `GMAIL_TOPIC_NAME`, `GMAIL_PUSH_SUBSCRIPTION` and `GMAIL_PUSH_SERVICE_ACCOUNT`) in the secrets file before you run `vibase-server setup`. Setup accepts them only at install, so this suits an instance with no owner to use the app (`--auth none`). While any of the five is set on the Worker, the app shows the values read-only as **Set by the deployment**.

To move such an instance to the app (there is no command for it):

1. Note the values, and remove the five lines from the secrets file.
2. Remove the same names from `vars` in the settings file (`<name>.json`).
3. Delete the Worker secret `GOOGLE_CLIENT_SECRET` (Cloudflare dashboard, the Worker's **Settings**, **Variables and Secrets**).
4. Run `vibase-server redeploy`.
5. Enter the values on **Connected accounts**, as in [step 2](#2-enter-it-in-vibase).

Gmail is off between steps 3 and 5. Connected mailboxes resume when you enter the same client.

Gmail also needs two instance keys on the Worker, `CREDENTIALS_KEY` (encrypts stored credentials) and `OAUTH_STATE_SECRET` (signs the connect flow). Every instance gets them at install or [upgrade](/deployment/upgrade/#instance-keys); if the Gmail setup says one is missing, run `vibase-server upgrade`. They are not Gmail settings: never delete or change them.
