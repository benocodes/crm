---
title: Webhooks
description: Have your instance call your workflow engine when something happens, and write a receiver that is safe against retries.
---

A webhook is how your instance tells your own workflow engine that something happened. Vibase does not run automations: it delivers a signed event to a URL you choose, and your engine (a Cloudflare Workflow, n8n, Windmill, or any HTTP endpoint) does the work with its own agent credentials.

To receive events in a Cloudflare Worker, write the receiver and the Workflow as one file on `@vibase/automation`: your instance's automations Worker starts a Workflow run per event, answers at once, and the Workflow reads the new email and proposes a reply for approval. [Write an automation](/guides/write-an-automation/) shows the file and how to deploy it.

## Subscribe

An agent subscribes with `POST /meta/v1/webhooks`. It needs `webhooks:write` to manage subscriptions and `webhooks:read` to list them and see their deliveries. It also needs `events:read` and the read scope of every event type it subscribes to, because a subscription delivers exactly what that agent could read from the event feed.

`events:read` is checked when events are dispatched, not when the subscription is created. A subscription whose agent lacks it is created without error and never receives an event, so if deliveries do not arrive, check the agent's scopes first (`events:read` and the read scope of each subscribed type). `vibase-server automations deploy` refuses a file that does not list `events:read`.

Changes to subscriptions themselves (created, updated, deleted, secret rotated) are recorded in the audit log, read with `audit.list` (`audit:read`), not in the event feed: there is no event type for them to subscribe to.

```bash
curl -X POST "$VIBASE_URL/meta/v1/webhooks" \
  -H "authorization: Bearer $AGENT_KEY" -H "content-type: application/json" \
  -d '{"url":"https://hooks.example.com/vibase"}'
```

- Without `event_types`, a subscription receives `interaction.created`. Pass up to 20 exact types, for example `["interaction.created","task.created"]`.
- The answer carries the signing secret (`whsec_` followed by base64) once. Store it as a secret of your receiver. `POST /meta/v1/webhooks/{id}/rotate-secret` makes a new one and keeps the old one signing for 24 hours, so you can change the receiver without losing deliveries.
- A subscription starts at the newest event when it is created. It delivers what happens after, not history.
- The target must be `https://`. A single agent may hold up to 10 subscriptions.
- `PATCH /meta/v1/webhooks/{id}` pauses (`status: "paused"`), resumes or edits it; `DELETE` removes it.

## Receive only the events you need

A subscription can filter by the record an event is about, so Vibase writes no delivery, sends nothing and invokes nothing for an event you would throw away. There are two optional keys, `where` and `becomes`, on `POST` and `PATCH /meta/v1/webhooks`:

- **`where`**: the event's record must match. The record is the event's `after` image (its `before` image on a deleted event).
- **`becomes`**: the record must match after the change and must not have matched before it. A create counts as becoming. It starts the rule, once: an edit to a record that already matched does not fire it. It is not available for a type ending in `.deleted`, which has no `after` image.

With both keys, both must hold: `becomes` says which change fires and `where` narrows which records.

Each key is an object from a field name to a condition string, in the same grammar as the list filters (`[not.]<operator>.<value>`, and a bare value means `eq`), or to a list of up to 4 conditions on the field, which are all required. An object holds at most 10 fields.

```bash
# Only inbound email (an agent subscribing for itself)
vibase webhooks create --url https://hooks.example.com/vibase \
  --event-types '["interaction.created"]' \
  --where '{"direction":"inbound","channel":"email"}'

# A deal worth 100,000 or more is won: it moves into one of the won stages
vibase webhooks create --url https://hooks.example.com/vibase \
  --event-types '["deal.stage_changed"]' \
  --becomes '{"stage_id":"in.(<won stage id>,<other won stage id>)"}' \
  --where '{"amount_minor":"gte.10000000"}'
```

A deal that moves between two open stages does not fire the won-deal subscription, and neither does one that was already won: a later `deal.updated` that raises its amount is a different event type. A deal's won or lost `status` is worked out from its stage and is in no event, so you name the won stages by id (`vibase pipeline-stages list --kind won` lists them).

What you can filter on is checked when you create or update the subscription, and a refusal is `400 validation_error` naming the field and the event type:

- Each field must be a filter of that resource's list operation (`schema.get` shows them), for **every** type in `event_types`, and a value of its kind (an operator the field lacks, or a bad value, is refused).
- A content field (a message's `preview`) needs the content scope, which the agent that owns the subscription must hold.
- Changing `event_types` checks the stored conditions against the new types.
- `PATCH` replaces a key whole: an object sets it, `null` clears it, and a key you leave out stays as it was.
- Changing the conditions does not rewind or skip anything: events read after the change are filtered by the new conditions, and deliveries already recorded stay.

Filtering uses the event as the owning agent may read it. If the agent loses a scope after the subscription was made, an event whose filtered field it can no longer read is not delivered. Events that do not match are not recorded anywhere: `webhooks.deliveries` lists only what was delivered.

## What a delivery looks like

Every delivery is a `POST` with a JSON body and three Standard Webhooks headers:

| Header | Value |
|---|---|
| `webhook-id` | The event id. The same id on every attempt for that event. |
| `webhook-timestamp` | Unix seconds when this attempt was signed. |
| `webhook-signature` | `v1,<base64>` for each secret in force, separated by spaces (two during a rotation overlap). |

The body is the record `events.get` returns: the event `id`, `type`, `resource_type`, `resource_id`, `actor_id`, `before`, `after` and `created_at`. It carries ids and the changed fields, not message bodies or other content. Your workflow fetches what it needs with its own agent key, which is also why a delivery cannot leak more than that agent may read.

## Verify the signature

The signed text is `<webhook-id>.<webhook-timestamp>.<raw body>`, signed with HMAC-SHA256 keyed by the decoded `whsec_` secret. Verify against the raw body before parsing it. Accept the request if any `v1` signature matches, ignore other versions, and refuse a timestamp more than 5 minutes from your clock, in either direction.

With the `standardwebhooks` package:

```ts
import { Webhook } from 'standardwebhooks'

const wh = new Webhook(env.WEBHOOK_SECRET) // the whsec_... string
const event = wh.verify(rawBody, {
  'webhook-id': request.headers.get('webhook-id')!,
  'webhook-timestamp': request.headers.get('webhook-timestamp')!,
  'webhook-signature': request.headers.get('webhook-signature')!,
}) // throws when the signature or the timestamp is wrong
```

An automation file never writes this check: its events arrive through the instance's service binding, not over the internet, so its router verifies no signature.

## Answer fast, then work

Do nothing in the request except verify and hand off. Vibase waits 10 seconds for an answer and counts a slower one as a failure.

- Any `2xx` is success. Everything else is a failure and is retried: a `4xx` or `5xx` status, a timeout, a connection error, and a redirect (`3xx`; redirects are not followed).
- At this release `410 Gone`, `429` and a `Retry-After` header are ordinary failures like the rest: they are retried on the schedule below and change nothing else.
- Return `5xx` when you could not start the work, so Vibase retries. Return `2xx` when the work is already started or not wanted.

Delivery is **at least once and unordered**. The same event can arrive twice, and two events can arrive in either order. Use `webhook-id` as the idempotency key. In Cloudflare Workflows that is free: start the instance with `id` set to the `webhook-id`, treat "instance already exists" as success, and a re-delivery cannot run the work twice.

```ts
try {
  await env.WORKFLOW.create({ id: webhookId, params: event })
} catch (error) {
  // "already exists" means this event was started before: still answer 2xx
}
return new Response('ok') // 200
```

When order matters, read the feed in order instead of trusting arrival order.

## Retries and failed deliveries

Vibase sends from its per-minute schedule. A failed attempt is retried after 30 seconds, 5 minutes, 30 minutes, 2 hours, 6 hours, 12 hours, 24 hours (give or take 20 percent; a delay shorter than a minute waits for the next one). That is 8 attempts over about 45 hours. A delivery that fails every attempt is marked `dead`.

`GET /meta/v1/webhooks/{id}/deliveries` lists deliveries with `status` (`pending`, `delivered`, `dead` or `cancelled`), `attempts`, `last_status_code` and `last_error`. The error codes are:

- `timeout`: no answer in 10 seconds.
- `connection_failed`: the connection failed or was refused.
- `http_status`: the answer was not a `2xx`; see `last_status_code`.
- `redirect`: the answer was a `3xx`.
- `sender_failed`: Vibase could not sign or send, or the delivery used up its attempts.
- `no_binding`: the subscription's address is `automation:<name>` and this instance has no automations service binding (see below).
- `automation_mismatch`: the address is `automation:<name>` but the subscribing agent no longer carries that automation name.
- `cancelled_subscription`: the subscription was deleted before the delivery was sent.
- `cancelled_scope`: the subscribing agent lost `events:read` or the right to see that event, or was disabled.

Response bodies are never stored. At this release Vibase does not disable a subscription or delete old deliveries on its own, whatever the receiver answers.

## Automation addresses

A subscription's `url` can also be `automation:<name>`, the internal address of an automation. Events then reach the automation's code through the instance's `AUTOMATIONS` service binding, not over the public internet: the request is the same `POST` (same headers, body, 10-second timeout, no redirects followed; the router does not check the signature, because only your instance can reach it) and the answer is judged by the same rules, so `last_status_code`, retries and `dead` read as they do for any URL. The address is accepted only for the agent that carries that automation name (otherwise `400 invalid_url`) and is checked again at each send. The automations deploy sets these addresses; it is not something a person types.

## Catch up after downtime

Push is a convenience over the event feed, not a replacement for it. If your receiver was down long enough for deliveries to go `dead`, or you are starting fresh, read the feed from the last event you processed:

```bash
curl "$VIBASE_URL/api/v1/events?type=interaction.created&after=$LAST_EVENT_ID&limit=100" \
  -H "authorization: Bearer $AGENT_KEY"
```

Pass the response's `next_cursor` as `after` until it is `null`. `vibase events tail` does the same from the command line and can follow new events. Start the same idempotent workflow for each event, with the event id as the instance id, so a caught-up event and a pushed event share one path.

## Scopes at a glance

| Who | Scopes |
|---|---|
| The subscribing agent | `webhooks:write`, `webhooks:read`, `events:read`, and the read scope of each subscribed type (`interactions:read` for `interaction.created`) |
| The workflow's agent (the example) | `interactions:read`, `contacts:read`, `messages:read`, `connections:read`, `action_requests:read`, and `messages:request_approval` to propose a reply (`messages:write` to send directly) |

The two can be the same agent or different ones. Keeping them apart means the key your workflow engine holds cannot change subscriptions.

## Operating an instance

- Webhook secrets are sealed with `CREDENTIALS_KEY` (base64 of 32 random bytes). `vibase-server init`, `setup` (at install) and `upgrade` put it on every instance, with or without Gmail. A Worker without it (a local one, or one deployed by hand) answers `501 webhooks_not_configured` to creating or rotating.
- `WEBHOOK_ALLOW_INSECURE_URLS=true` allows `http://` and loopback targets. Use it for local development only.
- Each minute's run has a work budget. `CRON_TICK_BUDGET` raises it from the default of 50 to as much as 1000 when you have many subscriptions and your plan allows the extra calls.
- On a remote environment, `vibase-server upgrade` migrates the databases before it deploys and adds a missing `CREDENTIALS_KEY`. A customer Clerk instance has no command for the scope catalog: add the new `webhooks:*` and `events:read` scopes there by hand.
