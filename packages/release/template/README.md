# Vibase deploy template

This repository is a template. The Deploy to Cloudflare button copies it to install [Vibase](https://github.com/benocodes/crm), a headless CRM for your agents, into your own Cloudflare account. It holds no application code: it installs `@vibase/server-d1` from npm.

## What happens next

The build installs the instance and ends with its address: open it and create your owner account.

Email is off. To send invitations and password resets by email, attach a folder to the instance (`npx @vibase/server-d1 init --worker <worker>`, with your Worker's name), set `transactional_email.from` in `vibase.json` and run `npx vibase-server redeploy`. The sender's domain has to be onboarded in Cloudflare Email Service first: see [Send invitations and password resets by email](https://docs.vibase.ai/deployment/transactional-email/).

Documentation: https://docs.vibase.ai
