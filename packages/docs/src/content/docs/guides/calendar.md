---
title: Google Calendar meetings
description: Have the meetings on a connected Google account's calendar show up in your CRM, choose which ones, and ask whether a contact has booked.
---

A connected Google account can bring its meetings into Vibase as well as its mail. Whatever a person used to book (a scheduling link, an appointment page, a plain invitation), the meeting lands on your Google Calendar, and about a minute later it is in your CRM.

Vibase only reads your **primary** calendar. It never creates, changes or answers anything in Google.

## Turn it on

1. **Once per instance, in Google Cloud.** In the project that holds your Google OAuth client, enable the **Google Calendar API** and add the scope `https://www.googleapis.com/auth/calendar.events.readonly` to the OAuth consent screen. It is a *sensitive* scope: an app in *Testing* mode works for its listed test users. See [Google sign-in and email](/deployment/sign-in-and-email/#google-calendar).
2. **For each account.** Connecting a Google account asks for calendar access along with mail. Leave it ticked. An account connected before this was added is reconnected once: on **Connected accounts**, open the account's **Settings** and choose **Reconnect** under **Calendar**. Only the person who connected the account is offered it.

Unticking calendar access on Google's consent screen is how you say no: the account stays a mailbox.

## What is captured

By default a meeting is captured only if all of these hold:

- it is not marked **private** or **confidential**;
- somebody **outside your team** is on it. Your own addresses and addresses on the connected account's domain are your team (a personal domain such as `gmail.com` is nobody's team);
- at least one of those outside people **is already a contact**.

Each has a switch in the account's **Settings**, under **Calendar**, all off to begin with:

| Switch | Field |
| --- | --- |
| Capture private events | `capture_private_events` |
| Capture internal-only events (including ones with only you) | `capture_internal_events` |
| Capture events with no existing contact | `capture_events_without_contact` |

Only the person who connected the account can change them, in the app or from their own `vibase login`:

```bash
vibase connections update <connection_id> --capture-internal-events
vibase connections update <connection_id> --no-capture-internal-events
```

Turning a switch on takes in the meetings that now qualify within about a minute. Turning it off removes nothing. A meeting that was captured keeps following the calendar: if it moves, is cancelled, is made private or changes guests, the record changes with it.

**No contact is ever created from a meeting.** A guest who is not a contact is kept as an address; if you add them as a contact later, their meetings are already linked.

The first read covers the last 30 days and everything in the coming year. A meeting keeps its title, times, status, location and guests with their answers; descriptions and attachments are not stored. A meeting with more than 200 people is left out.

## Has this contact booked?

```bash
vibase calendar-events list --contact-id <contact_id> --booked-at gte.2026-12-01T09:00:00Z --status neq.cancelled
```

An empty `data` means no. `booked_at` is when the meeting was put on the calendar. To act as soon as one is booked, subscribe a [webhook](/guides/webhooks/) to `calendar_event.created`; a reschedule or a cancellation is a `calendar_event.updated`. An agent needs `calendar_events:read`.

## When meetings do not show up

The account's **Settings** says what is wrong under **Calendar**, and the connection record carries it as `calendar_last_error_code`, beside `calendar_last_synced_at`:

| Code | What to do |
| --- | --- |
| `calendar_api_disabled` | Enable the Google Calendar API in your Google Cloud project. Vibase tries again every hour. |
| `calendar_scope_missing` | Calendar access was removed at Google. Reconnect the account. |
| `invalid_grant` | Google no longer accepts the connection. Reconnect the account. |
| `calendar_rate_limited`, `calendar_server_error`, `calendar_request_failed`, `calendar_sync_expired`, `calendar_page_changed` | Nothing: Vibase tries again within a minute. |

No error and nothing new usually means the meeting does not qualify: check the three rules above.

Disconnecting an account stops reading its calendar and keeps what was captured. Removing the mailbox and its mail also removes the meetings only that account reported.
