# automation-example

Two automations on `@vibase/automation` ([[DX991]] D12). It is the worked example for the docs page [Write an automation](../docs/src/content/docs/guides/write-an-automation.md).

```text
Vibase ──POST /<name>──> Worker (the router) ──create({ id: webhook-id })──> Workflow of <name>
                         2xx at once                                                       read the message  (own agent key)
                                                                                            draft a reply     (draftReply, yours to replace)
                                                                                            propose it        (messages.send, reply mode)
```

- `src/reply-to-inbound.ts`: an inbound email becomes a proposed reply. `defineAutomation` declares `on`, `scopes` and a `where`; the class `ReplyToInbound` holds four named steps (`read-message`, `find-connection`, `draft-reply`, `propose-reply`), each returning plain data.
  It only reads inbound email and only proposes: the reply waits for a person or agent with `messages:write` to approve it.
- `src/deal-stage.ts`: a deal in a workspace with its own `__c` fields changes stage. Its types come from `workspace/generated/` (`vibase gen types` for `workspace/vibase.schema.json`); `test/deal-stage.typecheck.ts` shows the field typed and a misspelling refused.
- `src/worker.ts`: the local Worker entry: each class re-exported, each declaration registered by its file's name, the router as the handler (what `vibase-server` generates for a folder).
- `draftReply` in `src/reply-to-inbound.ts` is a pure function. Put your model call (the Vercel AI SDK, for example) there, as its own step.

To copy one: take its file from `src/`, install `@vibase/automation` and `@vibase/sdk`, and add its class and `register` line to `src/worker.ts` and a Workflow to `wrangler.jsonc` (binding `WORKFLOW_<NAME>`, class name as exported).

## Set up (no Cloudflare account needed to try it locally)

1. In your Vibase, create an agent for the automation with the scopes the file declares (`reply-to-inbound.ts`: `interactions:read`, `contacts:read`, `messages:read`, `connections:read`, `action_requests:read` and `messages:request_approval`), and an API key for it. Add `messages:write` instead of `messages:request_approval` only if you want it to send directly.
2. Copy `.dev.vars.example` to `.dev.vars` and set `VIBASE_URL` and the key of each automation you run (`VIBASE_API_KEY_REPLY_TO_INBOUND`, `VIBASE_API_KEY_DEAL_STAGE`).
3. `pnpm -C packages/automation-example dev` serves the Worker on `http://127.0.0.1:8789` with a local Workflow.
4. Subscribe an agent that holds `webhooks:write` and `events:read` (the default event type is `interaction.created`):

   ```bash
   curl -X POST "$VIBASE_URL/meta/v1/webhooks" -H "authorization: Bearer $AGENT_KEY" -H 'content-type: application/json' \
     -d '{"url":"http://127.0.0.1:8789/reply-to-inbound"}'
   ```

   A plain `http://` target needs `WEBHOOK_ALLOW_INSECURE_URLS=true` on Vibase and is for local use only. The router checks no signature: it is reached through your instance's service binding when deployed, so keep the local port to yourself.
5. Vibase's per-minute cron dispatches and sends; the next inbound email starts a Workflow instance and, a moment later, a pending `messages.send` request appears under `/api/v1/action-requests`.

## Deploy

This Worker is for local development. The router checks no signature, so a deployed one has no public address (no routes, no workers.dev URL): it is reached only through your instance's `AUTOMATIONS` service binding. An instance folder deploys its automation files with `vibase-server automations deploy`, which puts the keys (`VIBASE_API_KEY_<NAME>`) on the shared automations Worker. `pnpm -C packages/automation-example build` bundles this example with `wrangler --dry-run` (no login, nothing created).

## Tests

`pnpm -C packages/automation-example test` runs each automation's `run` in Node against a fake Vibase with the workerd step shim, the declarations' `where` in the wire form the subscription stores, the declared scopes against the real operation registry, the freshness of the `workspace/` fixture, and the loadability of each file under the `cloudflare:*` stubs. `pnpm -C packages/automation-example typecheck` also proves the type-level file `test/deal-stage.typecheck.ts`.
The end-to-end run (a real capture through workerd, no network) is `pnpm -C packages/server-d1 e2e:webhook-example`.
