---
title: workers.dev and custom domains
description: Deploy without a domain on workers.dev, then move to a custom domain later, and what the move breaks.
---

Setup normally needs a domain on your Cloudflare account. These two recipes cover the other cases.

## No domain: use workers.dev

Without a domain of your own, record `--workers-dev` instead of `--api-host` when you make the instance folder, in an empty folder:

```bash
npx @vibase/server-d1 init --env mycompany --workers-dev --owner-email owner@example.com
```

Then, in that folder, give `setup` the same flag instead of `--api-host`. The instance then lives on `<worker>.<subdomain>.workers.dev` (for `--env mycompany`, the Worker is `vb-mycompany`), and setup derives that host from your Cloudflare account's workers.dev subdomain. It works with Better Auth (the default) and with `--auth none`; it is refused with `--auth clerk`, which needs a custom domain.

```bash
npx vibase-server setup --workers-dev --owner-email owner@example.com --dry-run
```

```bash
npx vibase-server setup --workers-dev --owner-email owner@example.com
```

The account needs a workers.dev subdomain. If it has none, setup refuses and tells you where to register one (Cloudflare dashboard, Workers & Pages). Registering is an account-wide, one-time step that only you take: either in the dashboard, or by passing `--register-workers-subdomain <name>` once. Setup never registers one without that flag, never on a `--dry-run`, and never renames an existing subdomain.

```bash
npx vibase-server setup --workers-dev --register-workers-subdomain mycompany --owner-email owner@example.com
```

Everything else is as in [Deploy with the CLI](/deployment/self-hosting/): the same steps, the same owner invitation printed once, the same verify, now on the workers.dev host. The API token needs `Workers Scripts Read` to read the subdomain, and `Workers Scripts Edit` to register it; no zone permission is needed.

## Move to a custom domain

A workers.dev instance moves to a domain of your own with `vibase-server change-host`, which names the new host. `setup` moves no host: it installs, and refuses a host that differs from the record. Look first with `--dry-run`: it prints what the move breaks and what it would do, and changes nothing.

```bash
npx vibase-server change-host --api-host crm.mycompany.com --dry-run
```

```bash
npx vibase-server change-host --api-host crm.mycompany.com
```

It checks that the new host is on a zone in your account, keeps `workers_dev` on, adds the custom-domain route, rewrites the recorded host and `PUBLIC_BASE_URL`, deploys and verifies on the new host. The same command moves an instance between two custom domains: the old route is replaced, and because nothing deletes a DNS record or a custom domain, detach the old custom domain in the dashboard if it stays attached. The settings file changes only after the deploy succeeded, so if the deploy fails, run the same command again. A host that is already recorded is "nothing to do"; `vibase-server status` checks it. `vibase-server setup` does not move a host: it refuses one that differs from the record.

`change-host` changes configuration only. It deploys the build that is already live, so the instance must be at this package's version and commit with its migrations applied (where `status` reports nothing to do); otherwise it refuses and names `upgrade` or `redeploy` to run first. It also keeps the live custom schema: it attaches the schema file this machine records only when it is the one the Worker serves, and otherwise refuses and names `vibase-server redeploy --schema <path>`. It applies no schema change.

The issuer is the base URL, so a move signs everyone out: every session and token is refused on the new host. After it, people sign in again, run `vibase login` again on each machine, reconnect MCP clients to the new URL, and add the new Google redirect URIs it prints: `https://<new host>/auth/callback/google` on the Google sign-in OAuth client when Google sign-in is on, and `https://<new host>/oauth/callback/google` on the Gmail connection's OAuth client when Gmail is on. There is no grace period for the old issuer. Moving back to workers.dev, and moving a Clerk instance, are not offered.

It exits 0 when it is done (or there is nothing to do, or on a dry run), 2 when it refuses before any change, and 3 when something fails after the deploy began; the message then says where the instance stands.
