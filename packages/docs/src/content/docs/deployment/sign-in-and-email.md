---
title: Google sign-in
description: Turn on Sign in with Google; where Gmail and transactional email are set up.
---

## Sign in with Google (optional)

Google sign-in is off until the Worker has a Google OAuth client. Put both `AUTH_GOOGLE_CLIENT_ID` and `AUTH_GOOGLE_CLIENT_SECRET` in the secrets file before you run setup (both or neither: setup refuses half a pair), and setup puts them on the Worker. This is an install-time step: once the instance has an owner, setup refuses and there is no command to add the pair later. When Google is on, the closing output lists one manual item that no program can do for you: add the redirect URI `https://<your host>/auth/callback/google` to that Google OAuth client. Google accepts the sign-in only after you do. A Google account joins the workspace only through an invitation sent to its verified email.

## Gmail

Connecting Gmail mailboxes is separate from sign-in, and is set up in the app after the install. See [Gmail](/guides/gmail/).

## Transactional email

Vibase can email its own invitations and password reset links through Cloudflare Email Service, from a sender address you set in `vibase.json`. It is off until you set one, and setup says what that means:

> Email is not configured: there is no self-service password reset. A member who forgets their password gets a reset link from an owner; an owner gets one from `vibase-server owner-reset` (needs this instance's Cloudflare credentials). Invitation links are printed for you to send.

To turn it on, see [Send invitations and password resets by email](/deployment/transactional-email/).
