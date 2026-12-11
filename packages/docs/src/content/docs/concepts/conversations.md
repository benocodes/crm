---
title: Conversations and connections
description: Understand connected accounts, threads, messages, interactions, and files.
---

A **connection** links a provider account to Vibase. Gmail is the supported email provider in the current version. The connection manages provider authorization and synchronization; credentials stay inside Vibase. With calendar access granted, it also brings in the [meetings on the account's Google Calendar](/guides/calendar/).

## Threads, messages, and interactions

| Resource | What it answers |
| --- | --- |
| Thread | Which conversation does this message belong to? |
| Message | What was sent, by whom, and when? |
| Interaction | Who interacted with whom, in which direction, and when? |

A thread groups a conversation. A message records its time, preview, and attachment metadata. An interaction links the communication to participant identities with roles such as `from`, `to`, `cc`, and `bcc`; each participant also carries the display name the channel gave for that address (`name`, null when it gave none), so a sender's name lives on the participant, not on the message.

The interaction model lets you find communication by contact or identity. Threads can also be associated with other CRM records, such as a deal.

## Logging a touch

Not everything happens in a connected channel. `interactions.create` records a call, a meeting, a direct message, a follow, a connection request or a comment as an interaction with `origin` `logged`; it needs `interactions:write`. It records something that happened, never something planned (a plan is a task), and an email or a message cannot be logged this way.

Resolve or create each participant's identity first, mark whoever initiated as `from` and everyone else as `to`, and include at least one identity that is not your own. A logged touch counts towards a contact's `last_interacted_at` (and `last_contacted_at` when outbound) and emits `interaction.created` like a captured one. Give it an `external_ref` so that a retry or an import cannot log it twice on the same channel: the repeat is refused with `409 interaction_exists`. `summary` is the only text on the row; put meeting notes or a transcript in a note linked to the interaction.

## Correcting and deleting a logged touch

`interactions.update` changes any field you can give on create except `external_ref`, and `interactions.delete` removes the touch. Both need `interactions:write` and apply only to `logged` interactions: a captured one is the record of what a provider said, and both answer `409 interaction_captured`. Neither can be proposed for approval.

In an update, name only what changes. `participants`, when given, replaces the whole list, and `"summary": null` clears the summary. A change of `channel` that would collide with another touch holding the same `external_ref` is refused with `409 interaction_exists`.

A deleted touch leaves every read, including a contact's `last_contacted_at` and `last_interacted_at`, and its associations are deleted with it. Its `external_ref` can be used again. There is no undelete: log it again if you deleted it by mistake.

## Content and files

Raw message bodies are stored in object storage, with content operations providing authenticated access. Message responses include attachment metadata; file-content operations serve the stored bytes when available.

Read permission still applies when retrieving content. A reference to an attachment is not a public download URL.

## Capture and send

Provider synchronization captures messages into the conversation model. Sending uses a registered messaging operation. An agent with `messages:write` can send directly or choose review; an agent with `messages:request_approval` can propose a send.

Every send has a `category`: `outreach`, the default, or `service` (a support reply, an account notice, mail the person expects). Outreach to an address that belongs to a contact with `do_not_contact` is refused with `409 recipient_do_not_contact`, when a direct send is submitted or a proposal is approved. A send already queued when the flag is set is still delivered.

An asynchronous send creates an **action execution** that tracks queued work and its final outcome. Approval and execution are distinct: authorization permits the work, and execution records what happened when Vibase carried it out.

See [permissions and approvals](/concepts/permissions/) for review, the [records API](/api-reference/records/) for content and send operations, and the [workspace API](/api-reference/workspace/) for connections.
