---
title: Upgrade, redeploy and roll back
description: Check an instance, move it to a newer version, put a build on it, and what a rollback does not undo.
---

:::note[Connected to git? Push instead]
An instance a git repository deploys (one installed with the [Deploy to Cloudflare button](/deployment/deploy-button/)) needs none of this page: bump `@vibase/server-d1` in `package.json`, commit it and the lockfile, and push. This page is the command line's: deploying from a folder or a clone, checking, and rolling back.
:::

The version that deploys is the one the instance folder pins in its `package.json`. To move to a newer version, bump the pin, install, then upgrade, all in the instance folder (the one with `vibase.json`). If this machine has no folder for the instance, [attach it](/deployment/attach/) first.

```bash
npm install @vibase/server-d1@<version> --save-exact
```

Use your package manager's equivalent (`pnpm add`, `yarn add`) if the folder uses one. Versions are listed on the repository's Releases page. Commit the changed `package.json` and lockfile: the pin is how every machine gets the same version. A command run from another copy than the folder's is refused, and names `npx vibase-server <command>`, which runs the folder's.

`vibase-server deploy` is the command that makes the instance match the folder: it upgrades when the pin moved, applies a changed schema file, deploys the Worker when something server-side differs and reconciles the automations; a Deploy-button repository runs it on every push. `upgrade` and `redeploy` remain below.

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

Upgrade migrates the database, deploys the package's own Worker, verifies `/health` (version and commit), runs a read-only smoke and then deploys the folder's [automations](#automations). An instance behind the migrations required by its code refuses API work with `503 migrations_pending`. If an upgrade fails after it began, run `status`, then upgrade again.

### The Worker is always bundled

Every command that uploads the instance Worker (`setup`, `upgrade`, `redeploy`, `deploy`, `change-host` and the Deploy button's install) builds it from the folder: the package's `worker/core.js` and the files of `connectors/`, bundled together with the package's wrangler, then uploaded as that one bundle. With no connector the bundle is the core alone. The plan prints one line for it, `worker: bundle <digest> (<size> KiB), connectors: <ids>` (`no connector` when there is none), ending `, unchanged` or `, changed` against the bundle the live Worker was deployed with. Under it the plan lists one `connector workflow: vb-<id>-<key>-<env> (connector <id>), bound` or `new: this deploy binds it` line for each connector Workflow, and names any Workflow a removed connector left in your account, which the deploy never deletes. `deploy` on a current build deploys again when the bundle changed.

Before anything is read from your account or changed, the connectors folder is checked, also under `--dry-run`, and every problem is printed together with the exit code 2: `connectors/<file>: ...` for a file that does not build or declares something wrong, and `@vibase/connector is not installed in this folder: run npm install @vibase/connector@<version> ...` (or `... is installed in this folder but this vibase-server is <version> ...`) when a connector is there and the kit is missing or of another version. A connector that builds here but throws when Cloudflare loads it fails the upload: the command exits 3 and prints wrangler's error lines (`[ERROR]`, the `Uncaught Error: ...` that your connector threw with its stack line, and `[code: 10021]`), prints no `uploaded` line, and the running version, the committed `wrangler.jsonc` and `vibase.json` stay as they were.

Upgrade moves an instance forward by version. When the instance already runs this version but from a different build (a different commit), it does not say "nothing to do": it prints `same version, different build: live <sha>, package <sha>`, changes nothing and exits 2, and `status` reports the same line and exits 1. To put this build on the instance, use redeploy.

### Instance keys

Every instance has two Worker secrets, `CREDENTIALS_KEY` and `OAUTH_STATE_SECRET`. `upgrade` (and `redeploy`) puts either one when the Worker does not have it, which is how an instance installed without Gmail gets them. The value comes from the secrets file when the file holds one. Otherwise it is generated and added to the file before it is put on the Worker, and it is never printed. The plan names each key and where it comes from. A key the Worker already has is never replaced. If the instance already runs this build and only a key is missing, `upgrade` puts the key and deploys nothing.

Back up the secrets file after `CREDENTIALS_KEY` is generated: losing it makes stored credentials unreadable. The command refuses, before it changes anything, if it cannot list the Worker's secrets or cannot write a file it has to add a key to. If the put itself fails, run the command again: it puts the value already in the file. In a folder you [attached](/deployment/attach/), the secrets file holds no instance keys; if the Worker lacks one, the command generates it into that file.

## Deploy

```bash
npx vibase-server deploy --dry-run
npx vibase-server deploy
```

`deploy` runs the steps of `upgrade`, with one difference that matters when nothing moved: an instance already at this version still has its schema file applied and its Worker deployed when the file's digest differs from the live one, or when the Worker's settings differ from what the folder would deploy (apart from a setting changed in the dashboard, which is reported as [drift](/deployment/deploy-button/#your-own-worker-settings)). With nothing changed it says `plan: nothing to do, the instance is at <version>`. In an instance folder it needs a full `vibase.json` and a live Worker (a folder `init` wrote and `setup` has not run is refused, naming `setup`).

## Uncommitted folders

`deploy`, `upgrade`, `redeploy`, `setup`, `change-host`, `button-install` and `automations deploy` and `remove` refuse to run in a folder inside a git work tree with uncommitted changes, before they read anything remote. Files that are not yet tracked count; files git ignores do not; a change outside the folder does not. They list up to ten paths and say `commit and push, or deploy this exact state with --allow-dirty`. A commit that is not pushed is fine: no remote is read. Not checked: a folder outside git, a machine with no `git`, any `--dry-run`, and a Workers Build. After `init`, commit the folder before `setup`; `init`'s closing lines say so.

```bash
git add -A && git commit -m "deploy this"
npx vibase-server deploy
```

To deploy the uncommitted state as it is, say so:

```bash
npx vibase-server deploy --allow-dirty
```

## What the CLI is for

A push deploys, so you do not need the CLI for upgrades, schema changes or automations. It is for what git does not hold or cannot do:

- **Secrets:** set them with `wrangler secret put`, in the dashboard, or in the secrets file; none belongs in the repository.
- **A look before you commit:** `--dry-run` prints the plan and changes nothing.
- **Installs without the button:** `init` and `setup` ([Deploy with the CLI](/deployment/self-hosting/)).
- **Recovery and diagnosis:** `status`, `owner-reset`, `redeploy` (the rollback and `--schema`), `change-host`.
- **Deploying where no build runs:** from a machine, with `--allow-dirty` only when you mean to deploy that exact state.

## Redeploy

Redeploy puts the installed package's build on the instance, whatever is live: a new build of the same version, the same build again, or an older package over a newer instance (the rollback). It refuses no version or schema.

```bash
npx vibase-server redeploy --dry-run
npx vibase-server redeploy
```

It runs the same steps as upgrade (the migrations the instance lacks, control database first, then deploy, verify the version and commit on `/health`, smoke) and skips only the version and schema refusals. A database with nothing pending gets no migration command. If a failure happens after it began, run `status`, then redeploy again.

## Automations

An [automation](/guides/write-an-automation/) is a file in the folder's `automations/` folder; its name is the file's base name. `upgrade` and `redeploy` deploy them, so a change to an automation ships like any other change to the instance, and `npx vibase-server automations deploy` is only for deploying the automations by themselves. None of them needs a `vibase login`.

An instance has **one automations Worker**, `vb-automations-<env>`, always present (empty when the folder holds no automation file): it holds the code of every automation, has no route and no workers.dev address, and is reached only through the `AUTOMATIONS` service binding the instance Worker always carries. `setup` and `button-install` create it empty before the instance Worker when it is absent and never replace it; the other commands upload it when its build changed. If you ran automations on an earlier layout, delete each old `vb-auto-<name>-<env>` Worker and its Workflow by hand in the Cloudflare dashboard before the next `upgrade` (nothing deletes them for you, and one that still holds a Workflow name makes the upload fail).

If you delete `vb-automations-<env>` by hand, the next `redeploy`, `upgrade`, `deploy` or `change-host` creates it again (empty, then with your automations on the first run that uploads); until then your automations do not run, and Cloudflare refuses any other upload of the instance Worker, because its `AUTOMATIONS` binding names a Worker that does not exist (a plain `wrangler deploy` is not a supported way to deploy the instance).

```bash
npx vibase-server redeploy --dry-run
npx vibase-server upgrade --prune
```

- **Where it sits.** The automations come last: after the migrations, the schema file, the server deploy, the instance keys, verify and the smoke. The plan prints their section after the server's, under `--dry-run` too, and the run asks one question for all of it.
- **What an unchanged automation costs.** Each automation prints its block of lines, or just `<name>: no change` when nothing about it differs: its agent holds the declared scopes, its subscription holds the file's `on`, `where` and `becomes`, and its key and key secret are in place. The plan has one Worker line before them, `automations Worker vb-automations-<env>: upload` or `no change`: the one Worker is uploaded, once per run, only when it is missing or the build of the folder's files changed; it carries the digest of the build it was uploaded from (the plain var `VIBASE_AUTOMATION_DIGEST`). A run in which every automation is `no change` and nothing is pruned asks no question and writes nothing.
- **`upgrade` on an instance that is already current** says `plan: nothing to do, the instance is at <version>` only when no instance key is due and every automation is `no change`. When an automation changes it prints `plan: the instance is at <version>; only automations change` and runs just that part: no migration, no server deploy, no verify, no smoke.
- **No login, and the deploy agent.** Deploying automations needs no `vibase login`. Once the folder has an automation file (or you pass `--prune`) the run uses the instance's **deploy agent**, `vibase-deploy`: a reserved agent, made the first time it is needed, that may manage only automation agents, their keys and their subscriptions (it holds `agents:read`, `agents:write`, `webhooks:read` and `webhooks:write`, fixed in the server; nobody can edit, rename, sign in as or switch it off, and no other agent can hold those scopes). Each run mints a key for it straight into the control database, valid for 30 minutes, gives it only to the package's own `vibase` (`@vibase/cli`, installed with the server package; never one on your `PATH`, and no profile of yours is used) and revokes it when the run ends, whether it succeeded or not; a run that is killed leaves a key that expires by itself. The key's audit row records the commit (`cli <short commit>`, or `cli` outside a git repository). Keys of the deploy agent revoked or expired more than 90 days ago are deleted by the next run. Who may deploy is who holds your Cloudflare account and repository, as it already is: the key grants nothing they could not do by writing the databases. With no automation file and no `--prune` the run never mints a key and an upgrade touches nothing of it. A file that cannot be read or declares nothing it can run, and an event type the instance does not publish, are refused before anything changes (exit 2), and the message names the file.
- **A dry run mints a key too.** `--dry-run` reads the automations' state through the API, so it mints a key, reads and revokes it, and says so (`dry run: a deploy key was minted to read the automations and is revoked at the end of this run`): the one write a dry run makes (and, the first time, the creation of the deploy agent itself).
- **Remove one.** The agent of an automation carries its name in the `automation_name` field. An agent that carries a name for which there is no file is an *orphan*: every plan lists orphans, and only `--prune` (not `--yes`) removes them. Without `--prune` an orphan keeps its agent, subscriptions, keys, secret and Workflow but no longer runs: its code left the Worker with its file. Removing an automation deletes its subscription, revokes its keys, uploads the Worker without it, deletes its key secret and its Workflow, and disables its agent, which is kept with its history and loses the name; the other automations are not touched. So to turn an automation off, delete its file and run `upgrade --prune` (or `redeploy --prune`); the prune happens after every create and update of the run, and the run's one upload already leaves the orphan out. `--prune` cannot be combined with an automation name on `automations deploy`.
- **Rename is remove plus add.** Rename the file and the run creates a new agent for the new name, and lists the old one as an orphan until you prune it.
- **Adopt an agent by hand.** An agent whose `automation_name` is null is not an automation, even if its name matches a file. To make an existing agent the automation `lead-followup`, set the field: `vibase agents update <id> --data '{"automation_name":"lead-followup"}'`. Setting it to `null` releases the agent. A name is held by one agent at a time (`409 automation_name_exists` otherwise).
- **Without the server.** `npx vibase-server automations deploy` (it takes no name: the Worker is the folder's) and `automations remove <name>` work on the automations without touching the server. `remove` needs the folder's Cloudflare credentials and, if its file is still there, says so: the next run deploys it again.
- **If it fails.** A failure of an automation step is exit 3 and names it: `automations: <name>: <step> failed`. The server is already deployed, so run `upgrade` again (add `--prune` if you used it): it finds the server current and picks the automations up where they stopped, because everything is found by the automation's name.
- **The first run after the deploy agent exists.** The deploy agent arrives with a migration of the same release. A run that applies it plans the automations before the migrations without reading them (`the automations are planned after the migrations`: every file is shown as a first deploy, nothing is pruned, and the event types are checked against the package's own catalog rather than the old server's); after the server half it reads the automations, prints their plan after the server's lines, and goes on without asking again. `automations deploy` and `automations remove` deploy no server, so on an instance that does not have the deploy agent yet they are refused (exit 2) and name `vibase-server upgrade`.

A Workflow's name is `vb-auto-<automation name>-<env>`, at most 64 characters, and a Cloudflare account holds one Workflow per name. On one account, the automation `a-b` in the instance with env `c` and the automation `a` in the instance with env `b-c` would both be `vb-auto-a-b-c`: they collide. Keep environment names free of dashes, or keep automation names distinct across the instances that share one Cloudflare account.

## Custom objects and fields

A change to your schema file ships by commit and push in a repository a git build deploys, and from the command line through `redeploy` (or `deploy`), which attach the folder's file. The file's format, the plan it prints and its limits are in [custom objects and fields](/guides/schema/).

**Rollback does not undo migrations.** Redeploy from an older installed release deploys that release's Worker over the newer schema and never reverses a migration; it prints `note: rolling back code; the database schema is newer than this build and is not reversed`. Cloudflare's own `wrangler rollback` has the same limit. Roll back a Worker only to a version whose code works with the current schema. (`upgrade --rollback` no longer exists: use redeploy.)
