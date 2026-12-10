---
title: Upgrade, redeploy and roll back
description: Check an instance, move it to a newer version, put a build on it, and what a rollback does not undo.
---

The version that deploys is the one the instance folder pins in its `package.json`. To move to a newer version, bump the pin, install, then upgrade, all in the instance folder (the one with `vibase.json`). If this machine has no folder for the instance, [attach it](/deployment/attach/) first.

```bash
npm install @vibase/server-d1@<version> --save-exact
```

Use your package manager's equivalent (`pnpm add`, `yarn add`) if the folder uses one. Versions are listed on the repository's Releases page. Commit the changed `package.json` and lockfile: the pin is how every machine gets the same version. A command run from another copy than the folder's is refused, and names `npx vibase-server <command>`, which runs the folder's.

## Check status

```bash
npx vibase-server status
```

Status verifies the package files, asks the live instance for its version and migration state, and prints the upgrade plan. It changes nothing. It exits 0 when the instance runs this release with current migrations, 1 when it is behind, and 2 when it refuses to continue.

On an instance with a control database it also prints, with the `[control]` prefix, what the next repair sweep would do: `sweep: N subject(s) pending revocation` (removed members and disabled agents that still hold sessions or tokens) and `sweep: M orphan account(s) pending deletion` (sign-ups older than 24 hours that no invitation completed). The sweep runs by itself every minute; the counts are read-only and never change the exit code. A count that cannot be read prints `sweep: counts unavailable`.

## Upgrade

Upgrading is running the folder's newer, explicitly pinned version. Read the plan first, then apply it:

```bash
npx vibase-server upgrade --dry-run
npx vibase-server upgrade
```

Upgrade migrates the database, deploys the package's own Worker, verifies `/health` (version and commit) and runs a read-only smoke. An instance behind the migrations required by its code refuses API work with `503 migrations_pending`. If an upgrade fails after it began, run `status`, then upgrade again.

Upgrade moves an instance forward by version. When the instance already runs this version but from a different build (a different commit), it does not say "nothing to do": it prints `same version, different build: live <sha>, package <sha>`, changes nothing and exits 2, and `status` reports the same line and exits 1. To put this build on the instance, use redeploy.

### Instance keys

Every instance has two Worker secrets, `CREDENTIALS_KEY` and `OAUTH_STATE_SECRET`. `upgrade` (and `redeploy`) puts either one when the Worker does not have it, which is how an instance installed without Gmail gets them. The value comes from the secrets file when the file holds one. Otherwise it is generated and added to the file before it is put on the Worker, and it is never printed. The plan names each key and where it comes from. A key the Worker already has is never replaced. If the instance already runs this build and only a key is missing, `upgrade` puts the key and deploys nothing.

Back up the secrets file after `CREDENTIALS_KEY` is generated: losing it makes stored credentials unreadable. The command refuses, before it changes anything, if it cannot list the Worker's secrets or cannot write a file it has to add a key to. If the put itself fails, run the command again: it puts the value already in the file. In a folder you [attached](/deployment/attach/), the secrets file holds no instance keys; if the Worker lacks one, the command generates it into that file.

## Redeploy

Redeploy puts the installed package's build on the instance, whatever is live: a new build of the same version, the same build again, or an older package over a newer instance (the rollback). It refuses no version or schema.

```bash
npx vibase-server redeploy --dry-run
npx vibase-server redeploy
```

It runs the same steps as upgrade (the migrations the instance lacks, control database first, then deploy, verify the version and commit on `/health`, smoke) and skips only the version and schema refusals. A database with nothing pending gets no migration command. If a failure happens after it began, run `status`, then redeploy again.

## Custom objects and fields

A change to your schema file ships through `redeploy --schema <file>`. The file's format, the plan it prints and its limits are in [custom objects and fields](/guides/schema/).

**Rollback does not undo migrations.** Redeploy from an older installed release deploys that release's Worker over the newer schema and never reverses a migration; it prints `note: rolling back code; the database schema is newer than this build and is not reversed`. Cloudflare's own `wrangler rollback` has the same limit. Roll back a Worker only to a version whose code works with the current schema. (`upgrade --rollback` no longer exists: use redeploy.)
