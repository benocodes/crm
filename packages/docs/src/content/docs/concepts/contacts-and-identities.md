---
title: Contacts and identities
description: Understand people, their addresses, and how communication connects to CRM contacts.
---

A **contact** represents a person. An **identity** represents an address, such as an email address, a phone number or a public profile. Keeping them separate allows one person to have several addresses without creating a separate CRM contact for each one.

For example, Ada's contact record can have a work email and a personal email. Communication with either identity can be associated with the same person.

## Your addresses and their addresses

An identity can belong to a contact or be marked as your organization's own, whether it is an email address, a phone number or a public profile. Pass exactly one of `contact_id` or `own: true`. An own identity has no contact attached. Only a signed-in person can mark an identity as your own or give an own identity to a contact; an agent gets `403 user_required`. The mark records which addresses and accounts belong to your workspace.

Email identities are normalized to lowercase, and phone numbers are stored in E.164 form (`+14155550100`). Resolution operations help clients match known identities and create missing records using the backend's normalization rules.

## Public profiles

A person's public profiles are identities too, one kind per platform: `linkedin`, `x`, `github`, `instagram`, `facebook` and `tiktok`.

- **Give a URL or a handle.** `https://www.linkedin.com/in/Ada-Example/` and `ada-example` are the same identity. Vibase stores the lowercase handle, never the URL; a numeric Facebook profile id is stored as its digits.
- **Only profile URLs are accepted.** A post, a repository, a profile tab, a platform page, a short link (`lnkd.in`, `t.co`, `fb.me`, `vm.tiktok.com`) or a URL on another platform is refused with `400 invalid_identity`. Vibase makes no network call, so it does not check that a profile exists or whose it is.
- **Find a contact by profile.** `GET /api/v1/identities?kind=linkedin&value=<URL or handle>` finds the identity. `identities.resolve` returns its contact, and creates a contact (named from `name`) for an unknown handle.
- **One live identity per handle.** Adding a handle that is already recorded answers `409 identity_exists`. Merging contacts moves their profiles to the surviving contact, which can hold several handles on one platform.
- **A profile can be your own.** Mark your organization's account with `own: true`, under the same rules as an email address or phone number.
- **Capture does not use profiles.** Captured mail and form submissions match email addresses and phone numbers only.

A handle can change on its platform. A stored identity's `kind` and `value` cannot be edited, so delete it and create the new one. Adding and finding profiles needs the same contacts permissions as any identity.

## Merge duplicate contacts

If two contact records represent the same person, use the contact-merge operation. The surviving contact becomes the destination for the merged identity links and related CRM context. Use the registered operation so the backend applies its reference and conflict rules.

## Read a contact's activity

Interactions identify participants by identity. Contact-level activity follows those identity links, including after a merge, so clients can retrieve communication around a person across their addresses.

Contacts expose `last_contacted_at` for the latest outbound interaction and `last_interacted_at` for the latest interaction in either direction. These fields are derived from activity.

See [conversations and connections](/concepts/conversations/) for the difference between a message and an interaction, and the [records API](/api-reference/records/) for identity and merge operations.
