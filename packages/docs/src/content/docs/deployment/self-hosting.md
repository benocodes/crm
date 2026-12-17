---
title: "Advanced: deploy with the CLI"
description: "Deploy a Vibase instance to Cloudflare without git: make an instance folder, run an interactive setup from the command line, and claim the instance."
---

Each Vibase workspace runs in its owner's Cloudflare account: a Worker, two D1 databases (one for your CRM data, one for sign-in and access data) and an R2 bucket for message bodies and files. Sign-in, OAuth consent and CLI device login are built in, so you need no account beyond Cloudflare. This page installs one from the command line, with no git repository deploying it. Other situations (no domain, upgrades, Google sign-in, recovering the owner, Clerk) have their own pages, linked at the end.

:::tip[The easiest way is the button]
The [Deploy to Cloudflare button](/deployment/deploy-button/) installs Vibase with no terminal and connects it to a git repository, so every later change (an upgrade, your schema, an automation) is a commit and a push. The [quickstart](/getting-started/quickstart/) walks through it. Use this page when you want no git deploys, or a second instance in the same Cloudflare account (the button installs one per account).
:::

If an instance already exists and you only want to use it, see [using Vibase](/getting-started/quickstart/).

## Let your agent do it

Open your coding agent (Claude Code, Codex or another) in an empty folder and give it this prompt:

```text
Read https://docs.vibase.ai/.well-known/agent-skills/vibase-deploy/SKILL.md
and set up a new Vibase instance in my Cloudflare account with the CLI.
```

It asks for the instance name, domain and owner email, then runs the steps below. It never handles your Cloudflare token: you put that in the secrets file yourself. You still need everything in the next section.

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
| The email sender's zone (optional) | Zone Read, Email Sending Read: lets `setup` and `status` say whether your [sender can send](/deployment/transactional-email/#check-it) |

## 1. Make the instance folder

An instance is a folder. Make an empty one for it and run `init` there with `npx`: nothing is installed globally.

```bash
mkdir my-crm && cd my-crm
npx @vibase/server-d1 init
```

`init` asks for:

| Question | Answer |
| --- | --- |
| Instance name | Lower-case letters, digits and dashes, such as `mycompany`. It names the resources and the config files. The folder's name is offered when it is a valid one. |
| Domain | The domain Vibase is served from, on your Cloudflare account, such as `crm.mycompany.com`. |
| Owner email | The first owner. |
| Auth provider | Press Enter for Better Auth, the built-in sign-in. |
| Sender address | Optional, with Better Auth: the address invitations and password resets are sent from, on a domain [onboarded in Cloudflare Email Service](/deployment/transactional-email/#before-you-start). Leave it blank and email is off; you can add it later. |
| Email providers | `gmail` (the default) or `none`. |

It shows what it will write and asks `proceed? [Y/n]`. It writes the folder's files, then installs them with the package manager you ran it with, and prints the next command. Nothing in it touches Cloudflare yet.

**What is in the folder** (commit all of it, none of it is a secret):

- `vibase.json`: the instance's settings (name, host, auth provider, owner email). Setup completes it.
- `vibase.schema.json`: the instance's [custom objects and fields](/guides/schema/), empty to begin with.
- `package.json`: pins this exact version of `@vibase/server-d1`. The pinned copy is the one that deploys, so the folder, not the machine, decides the version. Later commands are `npx vibase-server <command>`, which runs that copy.
- `.gitignore`, which keeps the secrets, `node_modules/` and `.wrangler/` out of git.
- `AGENTS.md` and a one-line `CLAUDE.md` that imports it: the agent's entry point. A coding agent started in the folder reads `AGENTS.md`, and acts as whoever signed in with `vibase login` on that machine (by default you); to give it less, sign in with an agent's API key under another profile (see [create agents](/guides/agents/)). An `AGENTS.md` or `CLAUDE.md` you already have is kept as it is.
- `.agents/skills/` and `.claude/skills/` with `skills-lock.json`: the Vibase skills that ship in the pinned version, copied in by the install so they follow the pin.

**What stays on the machine:** the secrets file, `~/.config/vibase/instances/<name>.env` (mode 600), which `init` writes with the secrets it generated and an empty line for each value only you can supply. To keep the secrets with the project instead, put a `.env` in the folder (it is gitignored); when it exists, it is read instead of the machine file, never both.

Commit and push the folder when you like: `init` never runs git, and says when the folder is not a repository yet. On a second machine, clone it and run `npx @vibase/server-d1 init` in the clone: it installs the pinned copy, writes the machine's secrets file (with empty Cloudflare lines to fill) and checks it can reach the instance. Run every later command in the folder.

Open the secrets file and fill in the two values only you can supply:

```dotenv
CLOUDFLARE_ACCOUNT_ID=your_cloudflare_account_id
CLOUDFLARE_API_TOKEN=your_cloudflare_api_token
```

Keep this file: later commands read the secrets from it, and a regenerated `AUTH_SECRET` would sign everyone out. Back up `CREDENTIALS_KEY` too: every instance has one, and losing it makes stored credentials (connected mailboxes, webhook secrets) unreadable.

## 2. Set up

```bash
npx vibase-server setup
```

Setup prints its plan and asks `proceed? [Y/n]`. Then it creates the Cloudflare resources, migrates both databases, bootstraps the workspace, deploys the Worker, sets its secrets and verifies the result. Add `--dry-run` to read the plan without changing anything. If a step fails, setup names it and stops: fix the problem and run the same command again, because setup installs a new instance or resumes an unfinished install. Existing matching configuration is kept. When setup finishes, `vibase.json` is complete: commit and push the folder.

Setup refuses, changing nothing, once there is an owner or a custom schema, and names the command for the job instead: `status` to look, `upgrade` or `redeploy --schema` to deploy, `change-host` to move to another host, `owner-reset` for a lost owner login, the owner's **Connected accounts** page (`/app/accounts`) for Gmail (on `--auth none` Gmail is set at install only), and the API or `vibase` for agents and keys.

A new instance gets these resources: the Worker `vb-<name>`, the D1 databases `vb-crm-<name>` and `vb-control-<name>`, and the R2 bucket `vb-bodies-<name>`.

## 3. Claim the instance

The last lines of setup's output are the **owner invitation link**. It is shown once and stored nowhere, so copy it now. Open it in a browser and create the owner account. While the instance has no owner, you can also [claim it in the browser](/deployment/claim/). Then check the instance:

```bash
npx vibase-server status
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
- [Google sign-in](/deployment/sign-in-and-email/)
- [Send invitations and password resets by email](/deployment/transactional-email/)
- [Recover the owner](/deployment/recover-owner/)
- [Attach an existing instance](/deployment/attach/): an instance that is already deployed, with no folder yet
- [Custom objects and fields](/guides/schema/), deployed with `npx vibase-server redeploy`
- [Set up without init, or in CI](/deployment/manual-setup/)
- [Install from a release tarball](/deployment/release-tarball/)
- [Use Clerk instead of Better Auth](/deployment/clerk/)
- [Deploy from source](/deployment/from-source/)
- Gmail needs a Google OAuth client (and Pub/Sub for live push). You can add it after the install: sign in as the owner and set it up on **Connected accounts** (`https://<your host>/app/accounts`), then connect the mailbox there. See [Gmail](/guides/gmail/).
