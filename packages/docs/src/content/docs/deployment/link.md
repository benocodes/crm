---
title: Connect the CLI to an existing instance
description: Rebuild the settings and secrets files for an instance that is already deployed, after lost files, on a new machine, or when a connected Git repository deploys it.
---

`vibase-server` manages an instance through two files on your machine: a settings file and a secrets file. If an instance is already deployed and you do not have them, `vibase-server link` reads the live Worker and writes them. Use it when:

- the files are lost;
- you are working on a new machine; or
- a connected Git repository deploys the instance (for example one installed with the [Deploy to Cloudflare button](/deployment/deploy-button/)), so no files were ever written on your machine, and you want to upgrade it or add custom objects.

It changes nothing on Cloudflare or in either database.

## Before you start

Install the package, at a version no older than the one the instance runs:

```bash
npm install -g @vibase/server-d1@<version>
```

Set your account ID and an API token in the environment:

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

## Link

Give the Worker's name, as the Cloudflare dashboard lists it under Workers & Pages. Read what it found first:

```bash
vibase-server link --worker vb-mycompany --dry-run
vibase-server link --worker vb-mycompany
```

It prints the host, the databases, the bucket, the variable and secret names, the live version and the files it would write, then asks `proceed? [Y/n]` (`--yes` skips the question). It writes:

- the settings file, `~/.config/vibase/instances/<name>.json` (`$XDG_CONFIG_HOME` replaces `~/.config` when set). It never overwrites one: move an old file aside, or pass `--settings <path>`.
- the secrets file, `<name>.env` beside it, mode 600, only when there is none. It holds the two Cloudflare values and nothing else. An existing secrets file is left as it is.

The instance's name (`<name>`) comes from the instance itself. A [Clerk](/deployment/clerk/) instance does not record it, so pass `--env <name>` there.

If you still have the secrets file, you do not need to export the two values: name the file with `--secrets-file <path>`, or, when it is at its usual path, give the instance's name with `--env <name>`. A value set in the environment takes precedence over the file.

`link` cannot read the values of the Worker's secrets and changes none of them. Upgrading does not need them on your machine.

## An instance with a custom schema

If the instance has [custom objects or fields](/guides/schema/), pass the schema file that was deployed:

```bash
vibase-server link --worker vb-mycompany --schema ./vibase.schema.json
```

`link` compares the file's bytes with what the live Worker carries, so it must be the exact file: a reformatted copy does not match. Without it, `link` refuses, because a later deploy without the file would drop the schema. If the live Worker carries a schema file it could not load, link without `--schema`, then attach a valid file with `redeploy --schema <path>`.

## When link refuses

A refusal writes nothing and says why. For example: the Worker is not a Vibase Worker or was never set up, its host cannot be determined, it has zone routes (the CLI deploys custom domains only), a settings file already exists, or the token lacks a permission.

## Next

```bash
vibase-server status --env mycompany
vibase-server upgrade --env mycompany
```

See [upgrade, redeploy and roll back](/deployment/upgrade/). To get an owner back in, see [recover the owner](/deployment/recover-owner/).

### Disconnect the Git repository

After linking, the first `upgrade` or `redeploy` that deploys and passes its health check and smoke ends with a one-time notice. If a Git repository deploys the Worker, disconnect it then: in the Cloudflare dashboard, Workers & Pages > your Worker > Settings > Builds > Disconnect. From then on, deploy with `vibase-server`. If no repository deploys the Worker, there is nothing to do.

A dry run or a run that fails does not show the notice: until a deploy from your machine works, the repository may be your only way to deploy.
