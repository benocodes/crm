---
title: Deploy Vibase
description: "Deploy your own Vibase instance to Cloudflare with an interactive setup: install, answer a few questions, and claim the instance."
---

Each Vibase workspace runs in its owner's Cloudflare account: a Worker, two D1 databases (one for your CRM data, one for sign-in and access data) and an R2 bucket for message bodies and files. Sign-in, OAuth consent and CLI device login are built in, so you need no account beyond Cloudflare. This page is the shortest path from nothing to a running instance. Other situations (no domain, upgrades, Google sign-in, recovering the owner, Clerk) have their own pages, linked at the end.

Prefer no terminal? [Install with the Deploy to Cloudflare button](/deployment/deploy-button/).

If an instance already exists and you only want to use it, see [using Vibase](/getting-started/quickstart/).

## Before you start

- **Node.js 22.12 or later.**
- **A Cloudflare account** on the Workers Paid plan (password hashing can exceed the Free plan's 10 ms CPU limit on a cold start; this has not been measured on Cloudflare).
- **A domain on that Cloudflare account** for your instance, such as `crm.mycompany.com`. Cloudflare creates the DNS record itself. No domain? See [domains and workers.dev](/deployment/domains/).
- **An email address** for the first owner.
- **A Cloudflare API token** with these permissions (Cloudflare dashboard, My Profile, API Tokens), and your account ID:

The Cloudflare token needs these permissions:

| Scope | Permissions |
| --- | --- |
| Account | Workers Scripts Edit, D1 Edit, Workers R2 Storage Edit, Workers Tail Read, Account Settings Read |
| The domain's zone | Zone Read, Workers Routes Edit |

## 1. Install

```bash
npm install -g @vibase/server-d1
vibase-server --version
```

## 2. Answer a few questions

```bash
vibase-server init
```

Init asks for:

| Question | Answer |
| --- | --- |
| Instance name | Lower-case letters, digits and dashes, such as `mycompany`. It names the resources and the config files. |
| Domain | The domain Vibase is served from, on your Cloudflare account, such as `crm.mycompany.com`. |
| Owner email | The first owner. |
| Auth provider | Press Enter for Better Auth, the built-in sign-in. |
| Email providers | `gmail` (the default) or `none`. |

It shows what it will write and asks `proceed? [Y/n]`. Then it writes `vibase.json` (and an empty `vibase.schema.json`) into the current folder, which becomes the instance folder (commit both; they hold no secret), and, outside the folder, the secrets file (`~/.config/vibase/instances/<name>.env`, mode 600) with the secrets it generated. It prints the paths. Run `init` in an empty folder of its own (a `.git` or `README.md` is fine): it also writes `.gitignore`, a `package.json` that pins this version, and the agent's entry point (`AGENTS.md` and a one-line `CLAUDE.md` that imports it), and installs. An `AGENTS.md` or `CLAUDE.md` you already have is kept as it is. The install also copies the Vibase skills that ship in the pinned version into `.agents/skills/` and `.claude/skills/` and records them in `skills-lock.json`, so they follow the pin: commit `AGENTS.md`, `CLAUDE.md`, `.agents/skills/`, `.claude/skills/` and `skills-lock.json`. A coding agent started in the folder reads `AGENTS.md`, and acts as whoever signed in with `vibase login` on that machine (by default you); to give it less, sign in with an agent's API key under another profile (see [create agents](/guides/agents/)). Run the later commands in that folder.

Open the secrets file and fill in the two values only you can supply:

```dotenv
CLOUDFLARE_ACCOUNT_ID=your_cloudflare_account_id
CLOUDFLARE_API_TOKEN=your_cloudflare_api_token
```

Keep this file: later commands read the secrets from it, and a regenerated `AUTH_SECRET` would sign everyone out. Back up `CREDENTIALS_KEY` too: every instance has one, and losing it makes stored credentials (connected mailboxes, webhook secrets) unreadable.

## 3. Set up

```bash
vibase-server setup
```

Setup prints its plan and asks `proceed? [Y/n]`. Then it creates the Cloudflare resources, migrates both databases, bootstraps the workspace, deploys the Worker, sets its secrets and verifies the result. Add `--dry-run` to read the plan without changing anything. If a step fails, setup names it and stops: fix the problem and run the same command again, because setup installs a new instance or resumes an unfinished install. Existing matching configuration is kept.

Setup refuses, changing nothing, once there is an owner or a custom schema, and names the command for the job instead: `status` to look, `upgrade` or `redeploy --schema` to deploy, `change-host` to move to another host, `owner-reset` for a lost owner login, the owner's **Connected accounts** page (`/app/accounts`) for Gmail (on `--auth none` Gmail is set at install only), and the API or `vibase` for agents and keys.

A new instance gets these resources: the Worker `vb-<name>`, the D1 databases `vb-crm-<name>` and `vb-control-<name>`, and the R2 bucket `vb-bodies-<name>`.

## 4. Claim the instance

The last lines of setup's output are the **owner invitation link**. It is shown once and stored nowhere, so copy it now. Open it in a browser and create the owner account. While the instance has no owner, you can also [claim it in the browser](/deployment/claim/). Then check the instance:

```bash
vibase-server status
curl https://crm.mycompany.com/health
```

Health reports an initialized instance with current migrations. A new custom domain can take a few minutes to resolve; if setup says `not reachable yet`, wait and run `status` again.

Now [sign in with the CLI](/getting-started/quickstart/), then [invite your agents](/guides/agents/).

## If something goes wrong

| Symptom | What to check |
| --- | --- |
| Setup stops at a named step | Fix the reported problem and run the same command again: setup resumes an unfinished install. |
| `status` says `cannot resolve <host> from this machine (DNS)`, or verify says `not reachable yet` | The host has no DNS answer on this machine yet. Wait a few minutes or flush the DNS cache, then run `status`. |
| Verify fails with `500` on `/.well-known/vibase` | The Worker has no `AUTH_SECRET` yet or it has not reached every edge: run the same command again, as setup resumes an unfinished install. |
| The program refuses the secrets file | Make it readable by you only: `chmod 600 <file>`. |
| You lost the owner invitation link | While the instance has no owner, [claim it in the browser](/deployment/claim/). See also [recover the owner](/deployment/recover-owner/). |

## More

- [Upgrade, redeploy and roll back](/deployment/upgrade/)
- [workers.dev and custom domains](/deployment/domains/)
- [Google sign-in and email](/deployment/sign-in-and-email/)
- [Recover the owner](/deployment/recover-owner/)
- [Connect the CLI to an existing instance](/deployment/link/): lost files or a new machine
- [Custom objects and fields](/guides/schema/), deployed with `vibase-server redeploy --schema`
- [Set up without init, or in CI](/deployment/manual-setup/)
- [Install from a release tarball](/deployment/release-tarball/)
- [Use Clerk instead of Better Auth](/deployment/clerk/)
- [Deploy from source](/deployment/from-source/)
- Gmail needs a Google OAuth client (and Pub/Sub for live push). You can add it after the install: sign in as the owner and set it up on **Connected accounts** (`https://<your host>/app/accounts`), then connect the mailbox there. See [Gmail](/deployment/sign-in-and-email/#gmail).
