---
name: vibase-connect
description: Get access to a Vibase instance (a headless, agentic CRM). Covers how to install the vibase CLI, sign in with device login or an API key, connect an MCP client, or give an automation its own agent account. Use when asked to connect to, log in to, or get credentials for Vibase, or when `vibase` or the instance's /mcp URL is mentioned.
---

# Connect to a Vibase instance

Vibase is a CRM with no app of its own. You reach an instance (one per organisation, at a URL like
`https://crm.mycompany.com`) through the `vibase` CLI, a remote MCP server at `<instance>/mcp`, or REST. Ask the user for the
instance URL; never guess it.

Docs: https://docs.vibase.ai/getting-started/quickstart.md, https://docs.vibase.ai/guides/cli.md,
https://docs.vibase.ai/guides/agents.md (invite agents, grant scopes), https://docs.vibase.ai/guides/mcp-and-rest.md. Index: https://docs.vibase.ai/llms.txt.

## Pick a route

| You are | Use |
|---|---|
| An agent with a shell | the CLI with its own **agent account** (device login) or an **API key** |
| An agent in an MCP client (Claude, Cursor, and others) | the instance's MCP URL; the client runs the OAuth flow |
| An app you are building | see the `vibase-build-app` skill |

## The CLI

```bash
npm i -g @vibase/cli          # needs Node 22 or later
vibase --version
vibase login --server https://crm.mycompany.com   # prints a URL and a code; a person approves in a browser
vibase me get                                    # who you are and what you may do
```

- `vibase --help` lists every resource this instance offers; `vibase <resource> --help` lists its actions. The commands
  come from the instance, so always read them from there.
- Put command words before flags. `--data '<json>'`, `--data @file.json` or `--data -` sends a body. `--all` follows pagination.
- Output is JSON (one record per line for lists). Exit codes: `0` ok, `1` API or network failure, `2` usage or config error.
- `--profile <name>` keeps identities apart.
- Inside an instance folder (one holding `vibase.json`), `--server` is not needed: `vibase` talks to the folder's `api_host`
  under the machine's login for it, and `vibase login` there signs in to that instance.

## Do not borrow the owner's login

A device login by an **owner** holds every permission, and the CLI warns about it on stderr. An agent should not use
that profile. Give the agent its own identity instead:

1. An owner creates an **invitation with the agent role** (`vibase invitations create --data '{"email":"...","role":"agent","delivery":"link"}'`; the link is shown once) and hands it to the agent.
2. The agent opens the link in a browser and signs up with an email address to claim it.
3. The agent runs `vibase --profile agent login --server <url>`. No human approval is needed. It prints its agent id.
4. An owner grants scopes: `vibase agents update <agent-id> --data '{"scopes":["contacts:read","contacts:write"]}'`.
   Change one grant with `--add-scopes '[...]'` and `--remove-scopes '[...]'`. Disable with `--data '{"disabled":true}'`.

A new agent has **no permissions** until an owner grants them, so an empty `me get` scope list is normal, not a bug.

For an API key, pass it on stdin, never as an argument:

```bash
printf '%s' "$VIBASE_API_KEY" | vibase login --api-key --server https://crm.mycompany.com
```

## MCP

Add `https://crm.mycompany.com/mcp` to a client that supports remote MCP with OAuth. The person completes consent in a
browser. The connected agent then appears on the instance's `/app/agents` page, and an owner grants its scopes (the page
shows the command; it does not edit permissions). Discovery of every URL: `GET <instance>/.well-known/vibase`.

## Permissions in one minute

Per resource an owner grants `read`, `request_approval` or `write`. `write` includes proposing; `read` is separate, so an
agent that edits records usually needs both. With `request_approval` you cannot act, only propose through
`action_requests.create` for someone with write authority to approve. Details:
https://docs.vibase.ai/concepts/permissions.md.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `403` with a missing-scope message | an owner has not granted that scope; ask for it, do not look for a workaround |
| `403 organization_forbidden` | the account has no recognised role; ask the owner to check the invitation |
| device login unavailable | the owner must enable it on the instance |
| `vibase: command not found` | the npm global bin directory is not on `PATH` |

Never print, log or commit a token or API key.
