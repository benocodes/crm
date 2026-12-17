# @vibase/server-d1

A prebuilt vibase Worker core for Cloudflare D1 (every deploy bundles it with the instance's connectors), the workspace app and auth pages, the D1 migrations and a base Worker config with no instance in it, plus `vibase-server`, the program that sets up, checks, upgrades and redeploys an instance from them.

`release.json` lists the version, the source commit, the wrangler version this release was tested with and the migrations. The package installs that exact wrangler beside `vibase-server`.

Documentation: https://docs.vibase.ai.

```bash
mkdir my-crm && cd my-crm
npx @vibase/server-d1 init
npx vibase-server setup [--dry-run]
npx vibase-server status
npx vibase-server upgrade [--dry-run]
npx vibase-server redeploy [--dry-run] [--schema <path>]
```

An instance that is already deployed is attached the same way, in an empty folder: `npx @vibase/server-d1 init --worker <name> [--schema <path>]` reads the live Worker and writes the folder.

`init` with no flags asks for the instance name, API host, owner email and providers (or take them as flags). Nothing is installed globally: `init` runs from `npx @vibase/server-d1@<version> init` (the version is optional) and installs the pinned copy into the folder; every other command is `npx vibase-server <command>`, run inside the instance folder. The package that runs is the version that deploys: upgrading a server is running a newer pinned version (`upgrade` moves forward by version and stops, naming `redeploy`, when the instance runs the same version from a different build). `redeploy` puts this package's build on the instance whatever is live: a new build of the same version, the same build again, or an older package as a rollback. It refuses no version or schema, applies only the migrations the instance lacks and never reverses one, so a rollback runs older code on the newer schema (it prints one line saying so). `redeploy` attaches the folder's `vibase.schema.json` (`--schema <path>` takes another file for one run only); it validates the file (custom objects, and `extend` fields on contacts, companies, deals and tasks), applies its tables and columns to the database and attaches it to the Worker; the file's JSON Schema is `worker/vibase.schema.schema.json`. Until the package is on the registry, use the release's tarball by file: `npx --package ./vibase-server-d1-<version>.tgz vibase-server init --package ./vibase-server-d1-<version>.tgz` (for `init` only).

An instance is a folder: every command but `init` runs in it (or below it) and finds it by the nearest `vibase.json`, which holds the instance's settings, with `vibase.schema.json` beside it. The secrets are read from `--secrets-file`, else the folder's `.env` when it exists, else `$XDG_CONFIG_HOME/vibase/instances/<env>.env` (one file, mode 600, with `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`). A new instance starts with `vibase-server init` in an empty folder of its own, which writes `vibase.json` (the API host, the auth provider and the owner email you gave it), an empty `vibase.schema.json`, `.gitignore`, a `package.json` that pins this version (and installs it) and the machine's secrets file (generated secrets and an empty line for each value you supply), and prints the command to run next: `setup`, with no host, provider or owner flags to repeat (a flag that differs from `vibase.json` is refused). `setup`, `upgrade`, `redeploy` and `owner-reset` print their plan and ask `proceed? [Y/n]` once before the first change; `--yes` (or no terminal) skips it, and `--dry-run` reads only. `vibase-server --help` lists every flag.

`setup` installs a new instance or resumes an unfinished install (a failed step: run the same command again); it refuses, changing nothing, once there is an owner or a custom schema, and names the command for the job: `status` to look, `upgrade` or `redeploy --schema` to deploy, `change-host` to move to another host, `owner-reset` for a lost owner login, the owner's **Connected accounts** page (`/app/accounts`) for Gmail (on `--auth none` Gmail is set at install only), and the API or `vibase` for agents and keys. `--change-host` is not a `setup` flag.

Setup verifies through the Cloudflare API (the Worker's build and variables, its secrets, the host, both databases, the bucket) and makes one short request to `/health`; a host that does not resolve yet is reported as `not reachable yet` and does not fail the run. It ends with the owner invitation, or why there is none.

The stable paths other tooling may rely on are the package's `exports`: `./core` (the bundleable Worker core, composed with the instance's connectors by every deploy), `./wrangler.base.jsonc`, `./release.json`, `./migrations/*`, `./control-migrations/*` (the control-plane database's migrations), `./assets/*` and `./package.json`.

## Turning on email

Email is off by default: invitation links are handed over by the owner. To have the Worker email invitations instead, an operator turns it on by hand (setup does not):

1. In the Cloudflare dashboard, onboard a sending domain for Email Service (the domain's DNS must be on Cloudflare; arbitrary recipients need the Workers Paid plan; the service is in beta).
2. Add a `send_email` binding named `EMAIL` to the Worker config (`"send_email": [{ "name": "EMAIL" }]`) and a variable `AUTH_EMAIL_FROM` holding a bare sender address on that domain (for example `invites@example.com`).
3. Deploy. Both must be present; one without the other, or a malformed address, makes every request except `/health` answer `500` and the log names the variable.

With email on, `invitations.create` sends the link to the invited address by default and does not return it (`delivery: "email"`); pass `delivery: "link"` to get the link back instead. A failed send revokes the invitation and answers `502 email_send_failed` (if that revoke also fails the invitation stays pending until it expires or an owner revokes it). Accepting an emailed invitation records the address as verified.

Email also turns on self-service password reset: `/app/sign-in` then shows "Forgot password?", which asks `POST /auth/request-password-reset` for a link and emails it (valid one hour, answered the same for every address, at most 5 requests per hour per client IP; a completed reset signs the person out everywhere). Owner-issued reset links stay returned links and are never emailed. With email off, `/app/sign-in` keeps telling people to ask an owner and the request is refused. Email applies to the built-in provider (`AUTH_PROVIDER=better-auth`) only.

Node 22 or newer. Licence: MIT.
