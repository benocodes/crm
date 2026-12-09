---
title: Command line
description: Sign in, discover commands, and work with records from the Vibase CLI.
---

The CLI discovers operations from the instance you connect to. The examples use `pnpm vibase` from the repository root.

## Sign in to an instance

```bash
pnpm vibase login --server https://crm.mycompany.com
pnpm vibase me get
```

The CLI prints a URL and a code. Open the URL in a browser and approve the device login. On a Better Auth instance a plain `login` asks for full access as you: your role, read on every request, including permissions added to the instance later, so a new custom object needs no new sign-in. A login made before this version keeps its list, so run `vibase login` once to get full access. `--scope contacts:read,contacts:write` limits a login to that list instead. An agent account that signs in is given what it was granted at that moment, never full access. Device login is built into every Better Auth instance, so there is nothing to configure. (A Clerk instance needs device authorization enabled in Clerk; see [using Clerk](/deployment/clerk/).)

For API-key authentication, pass the key over stdin. With `VIBASE_API_KEY` supplied by your environment or secret manager:

```bash
printf '%s' "$VIBASE_API_KEY" | pnpm vibase login --api-key --server https://crm.mycompany.com
```

## Inside an instance folder

An instance folder holds a `vibase.json` with the instance's `api_host`. Run `vibase` anywhere inside that folder (or below it) and it talks to `https://<api_host>`, with no `--server`. The CLI looks for `vibase.json` in the current folder, then each parent; the nearest one wins. It reads only `api_host` and `env`, and writes nothing into the folder.

The server comes from the first of these that gives one: `--server`, `VIBASE_SERVER`, an explicit profile (`--profile`, `VIBASE_PROFILE`), the folder's `vibase.json`, then the default profile. A command with one of the first three never reads the file.

The credential is a profile you already signed in with on this machine for that server, chosen in this order: `VIBASE_API_KEY` if set; the profile named by the file's `env`; the default profile if it is for that server; the only profile for that server. If several profiles match and none of those rules picks one, the CLI refuses and names them: pass `--profile <name>`. If none matches, run `vibase login` in the folder.

```bash
cd my-instance-folder
vibase login          # signs in to the folder's instance, as the profile named by "env" (or "default")
vibase contacts list
vibase logout         # removes that profile, not your machine's default
```

`vibase login` in a folder refuses to replace a profile of that name that belongs to another server (pass `--profile <name>`). A `vibase.json` that is not valid, or that is not set up yet (`npx vibase-server setup`), is refused with its path. Credentials stay in your machine's profile store, never in the folder, and the folder's `.env` is never read for a login.

## Work with records

```bash
pnpm vibase --help
pnpm vibase contacts list --limit 10
pnpm vibase contacts create --name "Ada Lovelace"
pnpm vibase contacts get <contact-id>
```

Put command words before flags. Body properties become flags in kebab case; `--data` accepts a JSON body, `@file.json`, or `-` for stdin. Use `--all` to follow list pagination.

Output is JSON, or one record per line for lists. Errors go to stderr. Exit codes are `0` for success, `1` for an API or network failure, and `2` for usage or configuration errors.

## Give an agent its own identity

A device login by an owner holds the owner's permissions, and the CLI says so on stderr after login. Anything that uses that profile acts as the owner, so an agent should not share it. Give each agent its own identity and grant it only the scopes it needs. Create the agent first (`vibase agents create`), then give it a credential. An agent that can use a browser takes an invitation (`vibase invitations create --agent-id <id> --email <agent-email>`): it claims the link in a browser, then runs `vibase login` as itself. A headless agent takes an API key (`vibase api-keys create --agent-id <id>`, then `vibase login --api-key --server <url>`). Keep each in its own `--profile`, and grant scopes with `vibase agents update <agent-id>`. See [create agents and manage permissions](/guides/agents/).

## Use profiles and sign out

Use `--profile work` or `--profile agent` to keep identities separate. Profiles are stored under `$XDG_CONFIG_HOME/vibase/`, falling back to the platform's default config location.

```bash
pnpm vibase logout
```

OAuth logout revokes the refresh token and removes the saved profile. An already issued access token remains valid until expiry unless backend authorization blocks it.
