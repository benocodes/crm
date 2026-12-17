---
name: vibase-deploy
description: Set up a new Vibase instance (a headless, agentic CRM) in the person's own Cloudflare account. Use when asked to deploy, install or set up Vibase, to create a new instance, or to run vibase-server init or setup. Leads with the Deploy to Cloudflare button (the person clicks it; then every change is a git push), with the vibase-server CLI as the path without git. Covers what an agent never touches (the Cloudflare token, the owner link) and how to hand over once the instance is up.
compatibility: The button path needs only a browser for the person, and git and Node.js 22.12 or later for the clone. The CLI path needs Node.js 22.12 or later, npm, and a terminal in an empty folder.
---

# Deploy a Vibase instance

Vibase runs in its owner's Cloudflare account: a Worker, two D1 databases and an R2 bucket. The docs are the source of
truth for the steps and their output; read the page for the path you take and follow it, instead of working from memory:

- https://docs.vibase.ai/getting-started/quickstart.md (the button, then git push: the default path)
- https://docs.vibase.ai/deployment/deploy-button.md (what the button does, deploy by push, secrets)
- https://docs.vibase.ai/deployment/self-hosting.md (the CLI path, from an empty folder, with no git deploys)
- https://docs.vibase.ai/deployment/domains.md (no domain: workers.dev), https://docs.vibase.ai/deployment/attach.md (the instance already exists)
- Index: https://docs.vibase.ai/llms.txt

If the instance already exists, do not deploy: use the `vibase-connect` skill to get access.

## The default: the Deploy to Cloudflare button

The button is the easiest way to deploy, and the instance it makes is changed by `git push` from then on. You cannot click
it: give the person the link and let them do the browser part.

1. Give the person this link and say what it does (it copies a template repository into their GitHub account, creates the
   Cloudflare resources and deploys; around 2 minutes, nothing to fill in):
   https://deploy.workers.cloudflare.com/?url=https://github.com/benocodes/deploy-vibase-to-cloudflare
   They need a Cloudflare account with a workers.dev subdomain (the Workers Paid plan is recommended) and a GitHub account.
2. The build log ends with `https://<host>/app/setup`. Tell the person to open it and create the owner account **at once**:
   until someone claims it, anyone who can reach the address can. Never open that address yourself.
3. Ask for the repository URL the button made, then clone it, install and push what the install changed:
   `git clone <repository> && cd <folder> && npm install`, then `git add -A && git commit -m "install" && git push`.
4. Hand over to the `vibase-connect` skill so the person (and then you, under an agent account of your own) can sign in.

From then on every change is a commit and a push to the default branch, which the build deploys: a version bump
(`npm install @vibase/server-d1@latest --save-exact`, commit `package.json` and the lockfile), `vibase.schema.json`
(the `vibase-schema` skill), or a file in `automations/`. Secrets (Google sign-in, email and the like) are not in git: the
person sets them in the Cloudflare dashboard (see the deploy-button page). `npx vibase-server deploy --dry-run` in the clone
previews what a push will do without changing anything; it needs the person's Cloudflare credentials in the environment.

The button installs one instance per Cloudflare account. For a second one in the same account, or when the person asks for
the CLI or wants no git deploys, use the CLI path below.

## The CLI path, without git deploys

### Ask first

Ask the person for these. Never guess them:

1. The **instance name** (lower-case letters, digits and dashes, such as `mycompany`).
2. The **domain** the instance is served from, on their Cloudflare account (such as `crm.mycompany.com`), or that they have none and want workers.dev (`--workers-dev`).
3. The **owner email**: the first owner, who gets the invitation.
4. That the Cloudflare account is on the **Workers Paid plan**.
5. Optional: a **sender address** for invitations and password resets (such as `invites@mail.mycompany.com`). Its domain
   must be a zone on the same Cloudflare account, onboarded in Email Service by the person. Blank leaves email off; it can
   be turned on later (https://docs.vibase.ai/deployment/sign-in-and-email.md).

### The steps

1. Make an empty folder for the instance and run `npx @vibase/server-d1@latest init` there (`@latest`, so a stale
   npx cache or an older local copy is not what gets pinned), passing the answers as flags
   (`--env`, `--api-host` or `--workers-dev`, `--owner-email`, and `--transactional-email-from` when the person gave a
   sender; `--yes` skips its question once the person agrees to what it prints).
   It writes the instance folder and a secrets file outside it, and prints both paths. Nothing is installed globally.
2. Tell the person to open the secrets file `init` named and put in their Cloudflare account ID and API token themselves.
3. Run `npx vibase-server setup --dry-run` in the folder. Show the person the plan: it creates resources in their Cloudflare
   account (the Worker, two D1 databases, an R2 bucket and, with a domain, a custom-domain route).
4. The deploying commands refuse a folder with uncommitted changes, and `init` just wrote files, so commit the folder first (`git init` if it is not a repository, then `git add -A && git commit`; the secrets file is outside it). Then run `npx vibase-server setup --yes` **only after the person says to go ahead**. If a step fails, fix what it names and run the same command again.
5. Give the person the one-time **owner invitation link** setup prints at the end. It is shown once.
6. Run `npx vibase-server status` to verify, then hand over to the `vibase-connect` skill so the person (and then you, under
   an agent account of your own) can sign in.

## Rules (both paths)

- **Never ask for, print, read back or store the Cloudflare token or account ID.** The person puts them in the secrets file by hand. Do not
  read that file or any `.env`, do not look for a token on the machine, and do not pass one on a command line.
- **Never open the owner invitation link.** It is the owner's: opening it would claim the instance for you. Give it to the person and nothing else.
- Run `setup --yes`, `deploy`, `upgrade`, `redeploy` or any command that changes the instance only when the person asked for it. A push to a button repository's default branch deploys, so push only a change the person asked for. A dry run is always fine.
- Do not sign in as the owner or create the owner's account. The person does that in a browser.
- Commit the instance folder (`init` never runs git) before a deploying command; the secrets stay out of it. Never add `--allow-dirty` on your own: it deploys files that no commit holds, and only the person may ask for that.
