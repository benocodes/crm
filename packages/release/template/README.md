# Vibase deploy template

This repository is a template. The Deploy to Cloudflare button copies it to install [Vibase](https://github.com/vibase-ai/crm), a headless CRM for your agents, into your own Cloudflare account. It holds no application code: it installs `@vibase/server-d1` from npm.

## What happens next

The first build installs the instance and ends with its address: open it and create your owner account.

## Deploy by push

The repository is the instance. Every push to the production branch builds and runs `npm run deploy`, which runs `vibase-server deploy`: it makes the instance match what you pushed.

- **Upgrade:** change the version of `@vibase/server-d1` in `package.json` and push. The build upgrades the instance to it.
- **Schema:** edit `vibase.schema.json` (custom objects and fields) and push. The build applies it. Removing something takes an explicit `drop` entry in the file.
- **Automations:** add a file to `automations/` and push. The build deploys it (add `@vibase/automation` to `package.json` first).
- **Worker settings:** keep your own in `wrangler.overrides.jsonc`.
- **Invitation email:** commit a `vibase.json` with `{ "transactional_email": { "from": "invites@your-domain.example" } }` and push. The sender's domain has to be onboarded in Cloudflare Email Service first: see [Send invitations and password resets by email](https://docs.vibase.ai/deployment/transactional-email/).

Commit the lockfile your package manager writes: the build installs from it.

**Turn off preview builds** in the Worker's Settings, Builds: a build of any other branch deploys nothing and fails with a message saying so. The production branch is your repository's default branch; set the build variable `VIBASE_PRODUCTION_BRANCH` to name another.

## What the CLI is for

You do not need it to deploy. Use it for what git does not hold: secrets (the dashboard, or `wrangler secret put`), a `--dry-run` before you commit, recovery and diagnosis, and deploying where no build runs. From a clone of this repository, `npm install` then `npx vibase-server deploy` does what the build does; it refuses a folder with uncommitted changes unless you pass `--allow-dirty`.

Documentation: https://docs.vibase.ai
