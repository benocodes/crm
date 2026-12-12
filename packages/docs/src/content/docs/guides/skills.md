---
title: Skills
description: Install Vibase skills so your coding agent knows how to connect to Vibase, work in the CRM and build on it.
---

Skills are short instruction files in the open [Agent Skills](https://agentskills.io/specification) format. They teach a coding agent (Claude Code, Codex, Cursor and others) how to use Vibase, so you do not have to explain it each session.

| Skill | What it does |
|---|---|
| `vibase-connect` | Gets an agent or person access to an instance: CLI sign-in, API key, MCP, agent accounts. |
| `vibase-crm` | Does CRM work: discover the schema, search before creating, link records, filter, aggregate, propose changes for approval, run outreach. |
| `vibase-schema` | Adds fields to contacts, companies, deals and tasks, or new custom objects, in the schema file, and ships them with a redeploy. |
| `vibase-build-app` | Builds a dashboard or front end on an instance with the TypeScript SDK and OAuth sign-in. |
| `vibase-deploy` | Sets up a new instance in your Cloudflare account (`init`, `setup`), without ever handling your API token or the owner invitation link. |
| `vibase-claim-agent-invite` | Claims an agent account from an invitation link and signs the CLI in as that agent (macOS). |

## Install

Install them with the [`skills` CLI](https://github.com/vercel-labs/skills). It lists the skills and asks which to install:

```bash
npx skills add docs.vibase.ai
```

One skill by name:

```bash
npx skills add 'https://docs.vibase.ai#@vibase-crm'
```

Or from the GitHub repository:

```bash
npx skills add benocodes/crm
```

## For tools that read the index

This site publishes the skills at the Agent Skills well-known address. The index is [`/.well-known/agent-skills/index.json`](https://docs.vibase.ai/.well-known/agent-skills/index.json): each skill's name, description, URL and a SHA-256 digest of the file served. A client can fetch it, then verify each download against its digest.
