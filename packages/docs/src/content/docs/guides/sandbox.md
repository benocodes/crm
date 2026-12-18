---
title: The sandbox
description: Try capture, threading, replies and approvals on your own instance with a mailbox that has no provider behind it, driven by an agent.
---

The sandbox is an email connector with nothing behind it. You connect an address to it, an agent injects mail to that address, and the agent replies with the same `messages.send` it would use for Gmail. Capture, threads, contacts, approvals and webhooks all run as they do for a real mailbox; nothing leaves your instance, and no Google account is involved. Use it to build and test an agent before it touches real mail.

A connector runs as part of your instance with the same access as Vibase itself. Install only connector code you trust or have reviewed. The sandbox is published by Vibase, as is `@vibase/connector`, the kit it is written with.

## Install it

In your instance folder (the one that holds `vibase.json`), install the package at the same version as `@vibase/server-d1` and add a one-line file named for the connector:

```bash
npm install @vibase/connector-sandbox
```

```ts
// connectors/sandbox.ts
export { default } from '@vibase/connector-sandbox'
```

Commit it and deploy as usual (`git push` for a button install, or `vibase-server redeploy`). The deploy prints `connectors: sandbox`, and `schema.get` lists it under `connectors` with `injectable: true`.

## Connect an address

A person signed in connects it, as for any connector. Any address works; the account is the address in lower case:

```bash
curl -X POST "$VIBASE_URL/meta/v1/connections" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"connector":"sandbox","address":"me@example.test"}'
```

The answer is the connection, with `capabilities` `capture` and `send`. A connection that captures also owns the address for capture: connect it without `capture` if another connection already captures that address.

## Inject mail and reply

An agent holding `messages:write` injects an inbound message:

```bash
curl -X POST "$VIBASE_URL/api/v1/messages/inject" \
  -H "Authorization: Bearer $AGENT_KEY" -H 'content-type: application/json' \
  -d '{"connection_id":"<id>","from":{"address":"ann@example.test","name":"Ann"},"to":["me@example.test"],"subject":"A question","text":"Can you help?"}'
```

It answers `201` with `message_id` and `thread_id`. The message is captured exactly as a provider's delivery would be (the raw original is kept as an `.eml`, the sender gets an identity, and a contact appears when you reply), and `message.created` reaches any webhook subscribed to it.

Reply with `messages.send` on the same connection (`mode: reply`, the `thread_id`). The sandbox answers `sent` at once and captures its own sent copy, so the thread shows both sides, the outbound message is marked as sent by the connection, and the recipient becomes a contact. A reply from the other side is another inject: name the sent message in `in_reply_to_message_id` and it joins the thread.

The sandbox keeps no state and scripts no replies. Every Message-ID it makes ends in `@sandbox.invalid`, a domain that never resolves.

## Remove it

`POST /meta/v1/connections/<id>/purge` with `{"confirm":"me@example.test"}` (a signed-in person) disconnects the connection and deletes the mail only it brought. Contacts and identities stay.
