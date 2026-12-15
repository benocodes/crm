---
name: vibase-deploy
description: Set up a new Vibase instance (a headless, agentic CRM) in the person's own Cloudflare account with the vibase-server CLI. Use when asked to deploy, install or set up Vibase, to create a new instance, or to run vibase-server init or setup. Covers what to ask the person, what an agent never touches (the Cloudflare token, the owner link) and how to hand over once the instance is up.
compatibility: Needs Node.js 22.12 or later, npm, and a terminal in an empty folder.
---

# Deploy a Vibase instance

Vibase runs in its owner's Cloudflare account: a Worker, two D1 databases and an R2 bucket. You set it up for a person with
`vibase-server`, the program in the `@vibase/server-d1` package. The deploy guide is the source of truth for the steps and
their output; read it first and follow it, instead of working from memory:

- https://docs.vibase.ai/deployment/self-hosting.md (the whole path, from an empty folder to a running instance)
- https://docs.vibase.ai/deployment/domains.md (no domain: workers.dev), https://docs.vibase.ai/deployment/deploy-button.md (no terminal)
- https://docs.vibase.ai/deployment/attach.md (the instance already exists: attach it instead of deploying)
- Index: https://docs.vibase.ai/llms.txt

If the instance already exists, do not deploy: use the `vibase-connect` skill to get access, or the attach page to make a folder for it. An instance installed with the Deploy button deploys by `git push` (the repository is the instance); to change one, edit the repository and push, or clone it and run `npx vibase-server deploy` there (see the deploy-button page).

## Ask first

Ask the person for these. Never guess them:

1. The **instance name** (lower-case letters, digits and dashes, such as `mycompany`).
2. The **domain** the instance is served from, on their Cloudflare account (such as `crm.mycompany.com`), or that they have none and want workers.dev (`--workers-dev`).
3. The **owner email**: the first owner, who gets the invitation.
4. That the Cloudflare account is on the **Workers Paid plan**.
5. Optional: a **sender address** for invitations and password resets (such as `invites@mail.mycompany.com`). Its domain
   must be a zone on the same Cloudflare account, onboarded in Email Service by the person. Blank leaves email off; it can
   be turned on later (https://docs.vibase.ai/deployment/sign-in-and-email.md).

## The steps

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

## Rules

- **Never ask for, print, read back or store the Cloudflare token or account ID.** The person puts them in the secrets file by hand. Do not
  read that file or any `.env`, do not look for a token on the machine, and do not pass one on a command line.
- **Never open the owner invitation link.** It is the owner's: opening it would claim the instance for you. Give it to the person and nothing else.
- Run `setup --yes`, `upgrade`, `redeploy` or any command that changes the instance only when the person asked for it. A dry run is always fine.
- Do not sign in as the owner or create the owner's account. The person does that in a browser.
- Commit the instance folder (`init` never runs git) before a deploying command; the secrets stay out of it. Never add `--allow-dirty` on your own: it deploys files that no commit holds, and only the person may ask for that.
