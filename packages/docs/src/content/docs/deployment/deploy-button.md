---
title: Install with the Deploy to Cloudflare button
description: Install Vibase into your Cloudflare account from a button, with no terminal, claim it in the browser, then deploy every change by pushing to git.
---

The Deploy to Cloudflare button installs Vibase without a terminal: it copies a template repository into your GitHub account, creates the Cloudflare resources, builds and deploys the Worker. You then claim the instance in the browser, and from then on a push to the repository deploys: the repository is the instance. For the command-line install, see [Deploy with the CLI](/deployment/self-hosting/).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/benocodes/deploy-vibase-to-cloudflare)

## Before you start

- **A Cloudflare account with a workers.dev subdomain.** The instance is served from `https://<worker>.<your-subdomain>.workers.dev`. If the account has none, the build refuses and says so. See [workers.dev and custom domains](/deployment/domains/).
- **The Workers Paid plan is recommended.** Password hashing can exceed the Free plan's 10 ms CPU limit on a cold start; this has not been measured on Cloudflare.
- **A GitHub account**, which the button uses to create your copy of the template.

You fill in nothing: the template asks for no settings, no keys and no email address.

## What the button does

The button creates two D1 databases (your CRM data, and sign-in and access data) and an R2 bucket for message bodies and files, then starts the template's first build. The template's `deploy` script runs `vibase-server deploy`, which, on this first build:

1. migrates both databases;
2. bootstraps the workspace, with no owner (you claim it next);
3. deploys the Worker;
4. creates the secrets the Worker needs (`AUTH_SECRET`, `CREDENTIALS_KEY`, `OAUTH_STATE_SECRET`) if they are absent;
5. verifies the instance.

The build log ends with the address `https://<host>/app/setup`: open it and create your owner account. A step that fails is named and stops the build; fix the cause and push or retry, and each step resumes where it stopped. After the install the same run carries on as any later push does (below) and repeats the address as its last line.

## Claim the instance

Open `https://<host>/app/setup` and [claim the instance](/deployment/claim/). Until you do, anyone who can reach the address can claim it, so do it as soon as the build finishes.

## Add Gmail

Gmail is off until Vibase has a Google OAuth client. Sign in as the owner, open **Connected accounts** (`https://<host>/app/accounts`) and set it up there, then connect a mailbox. See [Gmail](/guides/gmail/). After the claim, Gmail is set in the app, not in the repository.

## Deploy by push

The repository is the instance. Every push to the production branch builds and runs `npm run deploy`, which runs `vibase-server deploy`: it makes the instance match what you pushed. It never asks a question in a build.

- **Upgrade.** Change the version of `@vibase/server-d1` in `package.json` (and commit the lockfile: the build installs from it), then push. The build migrates the databases and deploys the new version. It refuses to go backwards: a pin older than the live version exits with status 2 and deploys nothing, and so does a pin of the live version built from another commit.
- **Schema.** Edit `vibase.schema.json` and push: the build applies it, and deploys the Worker again when the file changed. Removing an object or field takes an explicit `drop` entry in the file; see [custom objects and fields](/guides/schema/).
- **Automations.** Add a file to `automations/` (and `@vibase/automation` to `package.json`) and push: the build deploys it, with a key it mints for the run and revokes at the end. See [Upgrade, redeploy and roll back](/deployment/upgrade/#automations).
- **Nothing changed.** The build prints `plan: nothing to do, the instance is at <version>` and changes nothing.
- **Secrets.** The instance's own secrets are generated into the Worker when it lacks them. Anything else you set with `wrangler secret put` or in the dashboard; no secret lives in git.

### The production branch, and previews

Only the production branch deploys. It is the repository's default branch; set the build variable `VIBASE_PRODUCTION_BRANCH` in the Worker's Builds settings to name another. A build of any other branch prints the plan, deploys nothing and exits with status 2:

```text
<branch> is not the production branch (<name>): nothing was deployed. Turn off preview builds in the Worker's Builds settings to stop these checks.
```

Turn off non-production branch builds (Workers & Pages > your Worker > Settings > Builds) to stop them. When the build cannot tell which branch is the production branch, it refuses and names `VIBASE_PRODUCTION_BRANCH`. The template has no `previews` block, so a Preview of the instance cannot be deployed either.

### When a build refuses a setting changed in the dashboard

If a Worker setting of yours (`observability`, `logpush`, `tail_consumers`, `limits`) was changed in the dashboard, the build exits with status 2 before it deploys anything. It names each key, its live value and the line to commit in `wrangler.overrides.jsonc` to keep it:

```text
  "observability": {"enabled":false}
```

Commit that line and push to keep the live value, or undo the change in the dashboard to drop it. `--adopt-drift` and `--discard-drift` are the command line's: a build refuses them. See [Your own Worker settings](#your-own-worker-settings).

## Turn on email

Email is off on a new instance: invitation links are shown to you to send, and there is no self-service password reset. To have Vibase send them:

1. Onboard the sender's domain in Cloudflare Email Service ([what that needs](/deployment/transactional-email/#before-you-start)).
2. Add a file named `vibase.json` to the repository with the sender:

   ```json
   { "transactional_email": { "from": "invites@example.com" } }
   ```

3. Commit and push. The build deploys the Worker with email on.

`transactional_email` is the only key this file may hold in a repository made from the template; any other key is refused. See [Send invitations and password resets by email](/deployment/transactional-email/).

## Work from a clone

You do not need a terminal to deploy, and you can still use one. From a clone of your repository:

```bash
npm install
npx vibase-server deploy --dry-run
npx vibase-server deploy
```

It does what the build does, with the credentials from your environment or `--secrets-file`, and asks `proceed? [Y/n]` before it changes anything. It refuses a clone with uncommitted changes (a lockfile `npm install` wrote counts: commit it), listing the paths, unless you pass `--allow-dirty` to deploy that exact state. A dry run is never refused. Nothing checks that your clone matches what the build last deployed: deploy from an up-to-date checkout. See [What the CLI is for](/deployment/upgrade/#what-the-cli-is-for).

The old `vibase-server button-install` is now an alias of `deploy` for a clone; repositories made from the first template keep working once they pin this release.

## Your own Worker settings

Vibase generates the Worker's configuration on every deploy and turns Workers Logs on by default (`observability` enabled). Four settings are yours to change: `observability`, `logpush`, `tail_consumers` and `limits`. Put them in `wrangler.overrides.jsonc`, the file beside `wrangler.jsonc` in your copy of the template (it starts as `{}` under a comment). A key you write there replaces Vibase's value for that key whole, with no merging of sub-fields, so write the complete value:

```jsonc
{
  "observability": { "enabled": true, "head_sampling_rate": 0.1 }
}
```

Any other key is refused: the build exits with status 2, names the key and deploys nothing. A copy made from an older template has no such file and installs with the default. A dashboard change to one of these four settings is not overwritten silently: a build that would deploy over it refuses (see [When a build refuses a setting changed in the dashboard](#when-a-build-refuses-a-setting-changed-in-the-dashboard)), and a build with nothing to deploy leaves it alone. A repository with no overrides file yet keeps the live values on its first deploy.

In an instance folder (the one holding `vibase.json`) the same file sits beside `vibase.json`, and the commands that deploy (`setup`, `upgrade`, `redeploy`, `change-host`) read it. They create it as `{}` under a comment when it is missing, and never rewrite one that exists. After a deploy succeeds they also write `wrangler.jsonc` in the folder: the generated Worker configuration, under a header that says not to edit it, with a checksum. Commit both files. A hand edit of `wrangler.jsonc` is never overwritten: the command exits with status 2 before it does anything, lists the keys that differ (the four above belong in `wrangler.overrides.jsonc`; the others are generated from `vibase.json` and the release, so revert them or change `vibase.json`), and says to delete `wrangler.jsonc` and run the command again once they are moved. A file that is only out of date (an upgrade moved the compatibility date, a variable changed) is regenerated without a question. `vibase-server status` reports `wrangler.jsonc` as current, stale, edited or missing and changes nothing. `wrangler.jsonc` is a record, not the deploy's input: deploying by hand with `wrangler deploy` from the folder is not supported.

A setting changed outside the folder, in the Cloudflare dashboard, is caught before a deploy writes over it. The commands that deploy over an existing Worker (`setup`, `upgrade`, `redeploy`, `change-host`) compare the Worker's live settings with what the last deploy set (the committed `wrangler.jsonc`; with no usable one, with what this deploy would set). When one of the four settings of yours differs, the command exits with status 2 before it changes anything, also under `--dry-run`, and lists each key with its live value and the value this deploy would set. Add `--adopt-drift` to the command to keep the live value (the command writes it into `wrangler.overrides.jsonc` after the deploy succeeds, as a key edit that leaves your comments and other keys as they are), or with `--discard-drift` to deploy over it and leave the file as it is; both together are refused. A change to a setting Vibase owns (the compatibility date, `placement`, a variable) is reported, and the deploy restores it. A run that deploys nothing reads no settings. In a Workers Build the two flags do not exist: the build refuses with the line to commit instead. `vibase-server status` shows the same comparison and changes nothing.

A folder with no `wrangler.overrides.jsonc` yet, over a Worker that already exists (one attached with `init --worker`, or deployed from the Deploy button), keeps the live values of the four settings on its first deploy: the command creates the file holding the ones that differ from Vibase's defaults (`{}` when none does) and deploys them, with no refusal. Attaching writes neither file; the first deploy does.

## Secrets are not backed up

The installer generates the Worker's secrets inside the build and writes them nowhere else, so there is no copy to download. Losing the Worker loses them: credentials Vibase sealed with them (connected mailboxes, webhook secrets) can no longer be read, and everyone is signed out. Plan on reconnecting mailboxes after any loss of the Worker. Deleting the databases is a separate loss: it deletes the CRM data itself.

## One install per account

Use the button once per Cloudflare account. To run another instance in the same account, use the command-line install, [Deploy with the CLI](/deployment/self-hosting/).
