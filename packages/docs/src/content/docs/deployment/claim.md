---
title: Claim your instance
description: Make yourself the owner in the browser, on an instance that has no owner yet.
---

An instance that signs in with Better Auth and has no owner can be claimed in the browser. You need no invitation link and no secret.

1. Open your instance's URL and choose **Sign in**. While there is no owner, this takes you to the claim page, `/app/setup`.
2. Enter your email address and choose **Claim this instance**. That address becomes the owner. Nothing is emailed.
3. Finish on the invitation page that opens: create your account for the same address, with a password, or with Google if the instance has [Google sign-in](/deployment/sign-in-and-email/).

The claim closes once you are the owner. From then on, `/app/setup` says the instance already has an owner and links to sign-in.

:::caution
Until the instance has an owner, anyone who can reach its URL can claim it. Claim it as soon as it is deployed.
:::

## Before you finish

The instance has no owner until you create the account, so the claim stays open until then. If you leave the invitation page, claim again. Each claim cancels the owner invitation before it, whatever its email address, including the link that `vibase-server setup` printed. An invitation expires after seven days.

## If something goes wrong

- **Someone else claimed it first**, and you did not: reinstall the instance.
- **You lose access later:** whoever holds the instance's Cloudflare credentials can run `owner-reset`. See [Recover the owner](/deployment/recover-owner/).

An instance installed with the [Deploy to Cloudflare button](/deployment/deploy-button/) is claimed here: its build log ends with the `/app/setup` address.

The claim page exists only with Better Auth. It is not served with Clerk or with `--auth none`.
