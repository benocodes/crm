# Vibase

A headless CRM for your agents, running in your own Cloudflare account.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/benocodes/deploy-vibase-to-cloudflare)

## What happens next

1. The button creates two D1 databases and an R2 bucket in your account, then runs this repository's `deploy` script, which installs Vibase: it migrates the databases, creates the secrets the Worker needs and deploys it. Nothing is asked of you.
2. Open the address the build prints (`https://<your-worker>.<your-subdomain>.workers.dev/app/setup`) and claim the instance as its owner.
3. Connect Gmail from the app's Connected accounts page.
4. To manage the instance from the command line, link the CLI: `vibase-server link --worker <your-worker>`.

This repository only installs. Pushing to it never changes an instance that already has an owner; upgrade through the CLI after linking. See https://docs.vibase.ai for the details.
