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
  connect: async () => undefined,
  handle: async () => undefined,
})
```

Save it as `connectors/acme-mail.ts` in your instance folder: the file name is the connector's id. To install a package, one line is enough: `export { default } from '@vibase/connector-acme'`.

## The claim

`receives` says which of the provider's events reach the connector: every `where` key is a dotted path into the event, with the values it accepts. No `where` accepts every event of the provider; no `receives` accepts none. Two connectors of one provider must not accept the same event: the deploy refuses them unless some shared key has disjoint values. `matchesClaim` and `claimsIntersect` are the functions the deploy uses.
