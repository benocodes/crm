---
title: Attach an existing instance
description: Make an instance folder for an instance that is already deployed, on a new machine, after lost files, or when a connected Git repository deploys it.
---

This page is for [deploying with the CLI](/deployment/self-hosting/). An instance installed with the [Deploy to Cloudflare button](/deployment/deploy-button/) is changed by committing to its repository and pushing; you need no folder for it.

An instance is a folder, and `npx @vibase/server-d1 init --worker <name>` makes one for an instance that is already deployed: it reads the live Worker and writes the whole folder. Use it when:

- you have no folder for the instance (lost, or never made); or
- you want a folder of your own for an instance a Git repository deploys, for example one installed with the [Deploy to Cloudflare button](/deployment/deploy-button/). That is optional: such a repository deploys by push and can be cloned and deployed from as it is (below).

If the folder is in git, clone it instead and run plain `init` in the clone (see [Deploy with the CLI](/deployment/self-hosting/)).

## A button repository needs no attaching

A repository made from the Deploy button is deployed from by cloning it, not by attaching:

```bash
git clone <your repository> my-crm && cd my-crm
npm install
npx vibase-server deploy --dry-run
npx vibase-server deploy
```

`deploy` reads the clone's `wrangler.jsonc` (the button wrote the resource ids there) and the account, and writes nothing to the clone. Your Cloudflare credentials come from the environment, a `.env` in the clone, or `--secrets-file`. It refuses a clone with uncommitted changes unless you pass `--allow-dirty`. The push-to-deploy build and this command work side by side; neither checks the other. See [Install with the Deploy to Cloudflare button](/deployment/deploy-button/#work-from-a-clone).

It changes nothing on Cloudflare or in either database.

## Before you start

Make an empty folder for the instance. Set your account ID and an API token in the environment:

```bash
export CLOUDFLARE_ACCOUNT_ID=your_cloudflare_account_id
export CLOUDFLARE_API_TOKEN=your_cloudflare_api_token
```

The token is the one [setup uses](/deployment/self-hosting/#before-you-start):

| Scope | Permissions |
| --- | --- |
| Account | Workers Scripts Edit, D1 Edit, Workers R2 Storage Edit, Workers Tail Read, Account Settings Read |
| The domain's zone | Zone Read, Workers Routes Edit |

An instance on workers.dev needs no zone permission.

## Attach

Give the Worker's name, as the Cloudflare dashboard lists it under Workers & Pages. Read what it found first:

```bash
mkdir my-crm && cd my-crm
npx @vibase/server-d1 init --worker vb-mycompany --dry-run
npx @vibase/server-d1 init --worker vb-mycompany
```

To pin the folder to the version the instance runs, use that version: `npx @vibase/server-d1@<version> init --worker vb-mycompany`. The folder pins the version that runs `init` (or `--package <spec>`), and the pinned copy is the one that deploys.

It prints the host, the databases, the bucket, the variable and secret names, the live version and the files it would write, then asks `proceed? [Y/n]` (`--yes` skips the question). It writes the same folder as `init` does for a new instance:

- `vibase.json`, the instance's record, read from the live Worker.
- `vibase.schema.json`: the file `--schema <path>` names, copied in, or the empty declaration.
- `package.json` (the exact pin), `.gitignore`, `AGENTS.md` and `CLAUDE.md`, and then the install, which also copies in the skills.
- the secrets file, `<name>.env` under `~/.config/vibase/instances/`, mode 600, only when there is none. It holds the two Cloudflare values and nothing else. An existing secrets file is left as it is, and nothing secret is written into the folder.

It refuses a folder that is not empty (a `.git`, `README.md` or `LICENSE` is fine). The instance's name (`<name>`) comes from the instance itself. A [Clerk](/deployment/clerk/) instance does not record it, so pass `--env <name>` there.

If you still have the secrets file, you do not need to export the two values: name the file with `--secrets-file <path>`, or, when it is at its usual path, give the instance's name with `--env <name>`. A value set in the environment takes precedence over the file.

`init --worker` cannot read the values of the Worker's secrets and changes none of them. Upgrading does not need them on your machine.

## An instance with a custom schema

If the instance has [custom objects or fields](/guides/schema/), pass the schema file that was deployed:

```bash
npx @vibase/server-d1 init --worker vb-mycompany --schema ./vibase.schema.json
```

`init --worker` compares the file's bytes with what the live Worker carries, so it must be the exact file: a reformatted copy does not match. Without it, it refuses, because a later deploy without the file would drop the schema. If the live Worker carries a schema file it could not load, attach without `--schema`, then deploy a valid file with `redeploy --schema <path>`.

## When it refuses

A refusal writes nothing and says why. For example: the folder is not empty or is already an instance folder, the Worker is not a Vibase Worker or was never set up, its host cannot be determined, it has zone routes (the CLI deploys custom domains only), or the token lacks a permission.

## Next

In the folder:

```bash
npx vibase-server status
npx vibase-server upgrade
```

See [upgrade, redeploy and roll back](/deployment/upgrade/). To get an owner back in, see [recover the owner](/deployment/recover-owner/). Commit the folder: `vibase.json` is new.

### The notice about a Git repository

After attaching, the first `upgrade` or `redeploy` that deploys and passes its health check and smoke ends with a one-time notice: if a Git repository also deploys the Worker (the Deploy to Cloudflare button connects one), it deploys on every push and nothing checks it against this folder, so deploy from an up-to-date checkout, or disconnect a repository you no longer deploy from (Workers & Pages > your Worker > Settings > Builds > Disconnect). A button repository may stay connected.

A dry run or a run that fails does not show the notice.
