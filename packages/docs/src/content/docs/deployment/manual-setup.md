---
title: Set up without init, or in CI
description: Create an instance with flags and files instead of the interactive questions, keep the files elsewhere, and run without a terminal.
---

`npx @vibase/server-d1 init` is the normal way to start. Use this page when there is no terminal (a script or CI), or when you want the files somewhere else.

## Where the files live

An instance is a folder. Every `vibase-server` command except `init` runs in it (or in a subfolder), from the folder's own installed copy, `npx vibase-server <command>`, and finds it by the nearest `vibase.json` at or above the current folder:

- Settings: `vibase.json` in the instance folder. `init` writes it and `setup` completes it; commit it. It holds no secret.
- Schema: `vibase.schema.json` beside it ([custom objects and fields](/guides/schema/)).
- Secrets: the folder's `.env` when you have put one there, otherwise `$XDG_CONFIG_HOME/vibase/instances/<name>.env` (`~/.config` when unset). One file is read, never both. Mode 600, dotenv format: the program refuses a file that other users can read.

To keep the secrets elsewhere, name the file on every command:

```bash
npx vibase-server status --secrets-file ./mycompany.env
```

## Init with flags

Every question init asks has a flag, and with no terminal the flags are all it has (run it in an empty folder; it installs the folder's pinned copy of the package):

```bash
npx @vibase/server-d1 init --env mycompany --api-host crm.mycompany.com --owner-email you@example.com
```

Run `npx @vibase/server-d1 init --help` for the flags for the auth and email providers.

## Write the secrets file by hand

A secrets file you wrote works too. It needs your Cloudflare values:

```dotenv
CLOUDFLARE_ACCOUNT_ID=your_cloudflare_account_id
CLOUDFLARE_API_TOKEN=your_cloudflare_api_token
```

Setup generates a missing `AUTH_SECRET` (the key that signs sessions) and the two instance keys, `CREDENTIALS_KEY` and `OAUTH_STATE_SECRET`, when the Worker does not have them. It appends each one to the file before it puts it on the Worker, and never prints it. Keep the file and back it up: an install that stopped and resumes reads the secrets from it, and losing `CREDENTIALS_KEY` makes stored credentials unreadable.

## Set up without init

`setup` takes the instance from the folder's `vibase.json`, which `init` writes first (`init --workers-dev` records a workers.dev instance). The host, the provider and the owner email come from that file, and a flag that differs from them is refused. Without a `vibase.json` here or above, `setup` refuses and names `init`:

```bash
npx vibase-server setup --owner-email owner@example.com
```

`setup` installs a new instance or resumes an unfinished install; it refuses once there is an owner or a custom schema. After that, use `status` to look, `upgrade` or `redeploy --schema` to deploy, `change-host` to move to another host, `owner-reset` for a lost owner login, and the API or `vibase` for agents and keys. `--rotate-secrets` and `--operator-agent` act at install only, and `setup` refuses `--change-host` (`change-host` is its own command). On `--auth none` with `--operator-agent`, a run that fails after bootstrap is finished with `vibase-server redeploy`: bootstrap wrote the owner, so setup refuses.

## Skip the questions

`setup`, `upgrade`, `redeploy` and `owner-reset` print their plan and ask `proceed? [Y/n]` once, before the first change. `n` stops with nothing changed. `--yes` (`-y`) skips the question, and so does a run with no terminal on stdin. `--dry-run` reads only and never asks.
