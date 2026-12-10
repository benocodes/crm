---
title: Install with the Deploy to Cloudflare button
description: Install Vibase into your Cloudflare account from a button, with no terminal, then claim it in the browser.
---

The Deploy to Cloudflare button installs Vibase without a terminal: it copies a template repository into your GitHub account, creates the Cloudflare resources, builds and deploys the Worker. You then claim the instance in the browser. For the command-line install, see [Deploy Vibase](/deployment/self-hosting/).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/benocodes/deploy-vibase-to-cloudflare)

## Before you start

- **A Cloudflare account with a workers.dev subdomain.** The instance is served from `https://<worker>.<your-subdomain>.workers.dev`. If the account has none, the build refuses and says so. See [workers.dev and custom domains](/deployment/domains/).
- **The Workers Paid plan is recommended.** Password hashing can exceed the Free plan's 10 ms CPU limit on a cold start; this has not been measured on Cloudflare.
- **A GitHub account**, which the button uses to create your copy of the template.

You fill in nothing: the template asks for no settings, no keys and no email address.

## What the button does

The button creates two D1 databases (your CRM data, and sign-in and access data) and an R2 bucket for message bodies and files, then starts the template's first build. The template's `deploy` script runs `vibase-server button-install`, which:

1. migrates both databases;
2. bootstraps the workspace, with no owner (you claim it next);
3. deploys the Worker;
4. creates the secrets the Worker needs (`AUTH_SECRET`, `CREDENTIALS_KEY`, `OAUTH_STATE_SECRET`) if they are absent;
5. verifies the instance.

The build log ends with the address `https://<host>/app/setup`: open it and create your owner account. A step that fails is named and stops the build; fix the cause and push or retry, and each step resumes where it stopped.

## Claim the instance

Open `https://<host>/app/setup` and [claim the instance](/deployment/claim/). Until you do, anyone who can reach the address can claim it, so do it as soon as the build finishes.

## Add Gmail

Gmail is off until Vibase has a Google OAuth client. Sign in as the owner, open **Connected accounts** (`https://<host>/app/accounts`) and set it up there, then connect a mailbox. See [Gmail](/deployment/sign-in-and-email/#gmail). After the claim, Gmail is set in the app, not in the repository.

## Turn on email

Email is off on a new instance: invitation links are shown to you to send, and there is no self-service password reset. To have Vibase send them:

1. Onboard the sender's domain in Cloudflare Email Service ([what that needs](/deployment/transactional-email/#before-you-start)).
2. Attach the instance to a folder, as below (`npx @vibase/server-d1 init --worker <worker>`).
3. Add `"transactional_email": { "from": "invites@example.com" }` to the folder's `vibase.json`.
4. Run `npx vibase-server redeploy` there.

The template has no field for it: the setting lives in the instance folder. See [Send invitations and password resets by email](/deployment/transactional-email/).

## Attach the instance, then disconnect the repository

The template repository only installs. To upgrade, add custom objects or recover the owner, attach the instance: make an empty folder for it and run `init --worker` there:

```bash
mkdir my-crm && cd my-crm
npx @vibase/server-d1 init --worker vibase --dry-run
npx @vibase/server-d1 init --worker vibase
```

Use your Worker's name as the Cloudflare dashboard lists it (the template's is `vibase`, or the name of your repository copy). Then disconnect the repository (Workers & Pages > your Worker > Settings > Builds > Disconnect) and deploy from then on, in that folder, with `npx vibase-server upgrade`. See [attach an existing instance](/deployment/attach/).

## Later pushes

A push to your copy of the template runs the same build, and the build guards the instance:

- A push that changes nothing the build depends on (the same Vibase package version, the installer's variables untouched) resumes. Its deploy step is skipped because the live Worker is already this build, so a variable you edited in the dashboard that the installer does not set survives.
- A push that changes the pinned Vibase version fails the build and deploys nothing. So does a push after one of the installer's variables (`AUTH_PROVIDER`, `PUBLIC_BASE_URL` and the rest of the set it records) was edited in the dashboard, after the CLI upgraded or changed the Worker, or after the claim. The build exits with status 2 and says that the repository only installs and how to continue: disconnect the repository, attach the instance and upgrade with `npx vibase-server upgrade`.

## Your own Worker settings

Vibase generates the Worker's configuration on every deploy and turns Workers Logs on by default (`observability` enabled). Four settings are yours to change: `observability`, `logpush`, `tail_consumers` and `limits`. Put them in `wrangler.overrides.jsonc`, the file beside `wrangler.jsonc` in your copy of the template (it starts as `{}` under a comment). A key you write there replaces Vibase's value for that key whole, with no merging of sub-fields, so write the complete value:

```jsonc
{
  "observability": { "enabled": true, "head_sampling_rate": 0.1 }
}
```

Any other key is refused: the build exits with status 2, names the key and installs nothing. A copy made from an older template has no such file and installs with the default. A build that deploys replaces any dashboard change to these four settings with the value in this file, or with Vibase's default when the file has no such key. A build that skips its deploy (see Later pushes) leaves them alone.

In an instance folder (the one holding `vibase.json`) the same file sits beside `vibase.json`, and the commands that deploy (`setup`, `upgrade`, `redeploy`, `change-host`) read it. They create it as `{}` under a comment when it is missing, and never rewrite one that exists. After a deploy succeeds they also write `wrangler.jsonc` in the folder: the generated Worker configuration, under a header that says not to edit it, with a checksum. Commit both files. A hand edit of `wrangler.jsonc` is never overwritten: the command exits with status 2 before it does anything, lists the keys that differ (the four above belong in `wrangler.overrides.jsonc`; the others are generated from `vibase.json` and the release, so revert them or change `vibase.json`), and says to delete `wrangler.jsonc` and run the command again once they are moved. A file that is only out of date (an upgrade moved the compatibility date, a variable changed) is regenerated without a question. `vibase-server status` reports `wrangler.jsonc` as current, stale, edited or missing and changes nothing. `wrangler.jsonc` is a record, not the deploy's input: deploying by hand with `wrangler deploy` from the folder is not supported.

A setting changed outside the folder, in the Cloudflare dashboard, is caught before a deploy writes over it. The commands that deploy over an existing Worker (`setup`, `upgrade`, `redeploy`, `change-host`) compare the Worker's live settings with what the last deploy set (the committed `wrangler.jsonc`; with no usable one, with what this deploy would set). When one of the four settings of yours differs, the command exits with status 2 before it changes anything, also under `--dry-run`, and lists each key with its live value and the value this deploy would set. Add `--adopt-drift` to the command to keep the live value (the command writes it into `wrangler.overrides.jsonc` after the deploy succeeds, as a key edit that leaves your comments and other keys as they are), or with `--discard-drift` to deploy over it and leave the file as it is; both together are refused. A change to a setting Vibase owns (the compatibility date, `placement`, a variable) is reported, and the deploy restores it. A run that deploys nothing reads no settings. `vibase-server status` shows the same comparison and changes nothing.

A folder with no `wrangler.overrides.jsonc` yet, over a Worker that already exists (one attached with `init --worker`, or deployed from the Deploy button), keeps the live values of the four settings on its first deploy: the command creates the file holding the ones that differ from Vibase's defaults (`{}` when none does) and deploys them, with no refusal. Attaching writes neither file; the first deploy does.

## Secrets are not backed up

The installer generates the Worker's secrets inside the build and writes them nowhere else, so there is no copy to download. Losing the Worker loses them: credentials Vibase sealed with them (connected mailboxes, webhook secrets) can no longer be read, and everyone is signed out. No Vibase command re-creates a Worker over the existing databases. A reinstall is a new instance with new databases, and you reconnect mailboxes there. Deleting the databases is a separate loss: it deletes the CRM data itself.

## One install per account

Use the button once per Cloudflare account. To run another instance in the same account, use the command-line install, [Deploy Vibase](/deployment/self-hosting/).
