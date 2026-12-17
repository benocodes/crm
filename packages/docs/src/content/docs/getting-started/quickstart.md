---
title: Quickstart
description: Deploy a Vibase instance with the Deploy to Cloudflare button, change it by git push, then sign in, read and write records, and connect an agent.
---

Deploy an instance with the button and keep it in git, then install the command line client, sign in, make your first records, and connect an agent. Someone already runs an instance for you? Skip to [step 2](#2-install-the-client).

## 1. Deploy your instance

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/benocodes/deploy-vibase-to-cloudflare)

1. **Press the button.** It copies a template repository into your GitHub account, creates the Cloudflare resources and deploys the Worker, in around 2 minutes. You need a Cloudflare account with a workers.dev subdomain and a GitHub account; see [Install with the Deploy to Cloudflare button](/deployment/deploy-button/).
2. **Claim it.** The build log ends with `https://<host>/app/setup`: open it and create your owner account. Until you do, anyone who can reach the address can claim the instance, so do it now. See [claim your instance](/deployment/claim/).
3. **Clone the repository** the button made, install, and commit what the install changed:

   ```bash
   git clone <your repository> my-crm && cd my-crm
   npm install
   git add -A && git commit -m "install"
   git push
   ```

The repository is the instance: every push to its default branch deploys. From now on every change is a commit and a push.

| To | Do |
| --- | --- |
| Upgrade | `npm install @vibase/server-d1@latest --save-exact`, commit `package.json` and the lockfile, push. |
| Add custom objects and fields | Edit `vibase.schema.json`, commit, push. See [custom objects and fields](/guides/schema/). |
| Add an automation | Add a file to `automations/` (the first time, also `npm install @vibase/automation`), commit, push. See [write an automation](/guides/write-an-automation/). |
| Turn on Google sign-in, email and other secrets | Not in git: secrets are set in the Cloudflare dashboard or with the command line. See [deploy by push](/deployment/deploy-button/#deploy-by-push), [Google sign-in](/deployment/sign-in-and-email/) and [email](/deployment/transactional-email/). |

Gmail is set up in the app, on **Connected accounts** (`https://<host>/app/accounts`): see [Gmail](/guides/gmail/).

Prefer to deploy without git, or need more than one instance in a Cloudflare account? See [Advanced: deploy with the CLI](/deployment/self-hosting/).

## 2. Install the client

You need Node.js 22.12 or later, the URL of your instance (for example `https://crm.mycompany.com`), and, unless you are its owner, an invitation from the instance's owner.

```bash
npm i -g @vibase/cli
vibase --version
```

## 3. Sign in

Accept the invitation your instance's owner sends you (the owner skips this), then run:

```bash
vibase login --server https://crm.mycompany.com
```

Open the URL the CLI prints, enter the code if prompted, and approve the device login. The CLI stores the OAuth profile and refreshes access tokens automatically.

```bash
vibase me get
```

The result shows who you are and your role. If the role is missing, ask the owner to check your invitation and role, then sign in again to obtain a fresh session.

## 4. First reads and writes

```bash
vibase contacts create --name "Ada Lovelace"
vibase contacts list --limit 5
```

`vibase --help` lists every resource the instance offers, and `vibase <resource> --help` its actions. The [command line guide](/guides/cli/) covers profiles and sign-in; [create agents and manage permissions](/guides/agents/) covers agent accounts and API keys.

## 5. Connect an agent

Add `https://crm.mycompany.com/mcp` to a remote MCP client with OAuth support. Complete the browser consent flow, then see the connected agent on the instance's Agents page (`https://crm.mycompany.com/app/agents`) and narrow its permissions with the [CLI](/guides/cli/) if you want it to hold less than the person approved (the page does not edit permissions). OAuth consent is bounded by the person's role and what they approve.

For a standalone automation with its own account, follow [create agents and manage permissions](/guides/agents/). Give each agent the scopes it needs; [read, proposal, and write permissions](/concepts/permissions/) are separate choices.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Device authorization is unavailable | The instance's owner must enable device login; see [deploying Vibase](/deployment/self-hosting/). |
| `403 organization_forbidden` | Your account has no recognized role: ask the owner to check the invitation. |
| `vibase: command not found` | The npm global bin directory is not on your `PATH`. |
