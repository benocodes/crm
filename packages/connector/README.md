# @vibase/connector

The kit a Vibase connector is written with: `defineProvider`, `defineConnector`, the contract types, the host interface and the claim matcher. A connector is trusted code that your instance bundles into its Worker on deploy; it connects an outside provider (email, later direct messages) to the instance's capture and send.

## Install

```bash
npm install @vibase/connector
```

The package is ESM only, ships its own type declarations and has no dependencies. Install it at the same version as `@vibase/server-d1`: a deploy refuses a folder whose kit is at another version.

## One file

```ts
import { defineConnector, defineProvider } from '@vibase/connector'

const provider = defineProvider({ id: 'acme' })

export default defineConnector({
  id: 'acme-mail',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  receives: { where: { kind: ['mail'] } },
  // `connect` is asked to connect an address; it answers the account and what it will do (or `{ refused: { code, message } }`).
  connect: async ({ address, capabilities }) => ({ account_id: address, capabilities }),
  // `handle` runs for each event the claim accepts, with a host bound to this connector.
  handle: async (event, host) => {
    const [connection] = await host.connections()
    if (connection) await host.capture(connection.id, [/* CapturedMessage, at most 25 per call */])
  },
})
```

Save it as `connectors/acme-mail.ts` in your instance folder: the file name is the connector's id. To install a package, one line is enough: `export { default } from '@vibase/connector-acme'`.

## The claim

`receives` says which of the provider's events reach the connector: every `where` key is a dotted path into the event, with the values it accepts. No `where` accepts every event of the provider; no `receives` accepts none. Two connectors of one provider must not accept the same event: the deploy refuses them unless some shared key has disjoint values. `matchesClaim` and `claimsIntersect` are the functions the deploy uses.

## The host

`handle(event, host)`, `send`, `reconcile` and `inject` are given a host bound to the connector. It acts only on this connector's live connections and refuses any other by name:

- `host.connections()` lists them (`id`, `capabilities`, `address`); `host.setStatus(id, 'active' | 'reauth_required' | 'suspended', reason?)` changes one (the reason is logged, not stored).
- `host.capture(id, messages)` writes at most 25 messages per call through Vibase's own capture, as the connection's owner. The connection must be active and hold `capture`. A `CapturedMessage` is plain data: ids, `occurred_at`, participants, `text` and optional `html`, attachments with their bytes, and the raw original as bytes. It answers `{ captured, existing, skipped }`; a message already captured counts as `existing`, so a provider's retried delivery is safe.
- `host.settings()` reads the owner's settings of your provider; `host.credentials(id)` and `host.storeCredential(id, credential)` read and keep a connection's credential, sealed at rest.
- `host.workflow(name)` is the binding (`create`, `get`) of a Workflow this connector declared under `workflows`: `workflow_unknown` for any other name, `workflow_unavailable` when the instance has no binding for it.

A refusal is a `ConnectorHostError` whose `code` is one of `ConnectorHostErrorCode`: `connection_not_found`, `connection_not_owned`, `connection_not_active`, `capability_missing`, `too_many_messages`, `invalid_message`, `invalid_status`, `invalid_credential`, `workflow_unknown`, `workflow_unavailable`, `credentials_key_missing`, `settings_unreadable`.

## Webhooks

A provider that declares `ingress` receives requests of any method at `/connectors/<provider>/...`, with no Vibase sign-in: `ingress(request, settings)` checks the request and answers `{ events }`, or `{ refused: { status, code, message? } }` with a `4xx` status for one it rejects. Each event goes to the one connector whose claim accepts it; an event nobody claims is ignored. A connector that throws answers `500 connector_failed` for that request only, and the provider's retry is safe.

## Workflows and ticks

`workflows: { key: Class }` brings Cloudflare Workflows: each class is a plain class with `run(event, step, host)`, and the deploy exports it under its class name, binds it (`CONNECTOR_<ID>_<KEY>`) and names it `vb-<id>-<key>-<env>` (at most 64 characters; the key follows the id rule). Core constructs the class with the Workflow's own `ctx` and `env` and passes the host bound to your connector as the third argument. Do the work in `step.do` and return plain data from each step.

`tick: { every_minutes, run }` is a schedule: `every_minutes` is a whole number from 1 to 1440, and core's per-minute tick calls `run(host)` when the UTC minute since the epoch divides by it. A tick only dispatches (start a Workflow run, queue a step); it adds no cron trigger, runs after Vibase's own work under a deadline of 10 seconds per connector, and one that throws is logged by connector name and error class while the next connector's tick still runs. A tick Cloudflare misses is not caught up.

## Test it

`createFakeHost({ connections, settings, credentials, workflows })` is a host with nothing behind it, for your own tests. It refuses what the real host refuses with the same codes (a capture on a connection it was not seeded with, without `capture`, not `active`, or over 25 messages) and records what your connector did in `host.recorded` (`captures`, `statuses`, `storedCredentials`, `workflowCreations`).
