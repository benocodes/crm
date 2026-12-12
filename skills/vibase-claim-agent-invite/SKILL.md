---
name: vibase-claim-agent-invite
description: Claiming an agent invite using a browser - open a Vibase invitation link in an isolated browser session, create the agent account, keep its password in the macOS keychain, then sign the CLI in as that agent by device login under its own profile. Use when the user gives you an invite link (`<instance>/app/invite#token=...`) and asks you to claim your account, accept your invitation or sign in as your own agent.
compatibility: Requires macOS (the keychain's security command), the agent-browser CLI and the vibase CLI.
---

# Claiming an agent invite using a browser

An owner creates an agent, then an invitation for it. Whoever signs up through the link **becomes that agent** (same ID, name and scopes).
Background: https://docs.vibase.ai/guides/agents.md, "Create an agent account". This covers Better Auth instances; Clerk invites work
differently (same guide).

Claim only when the user asks you to claim it. The request covers this account and this sign-in, nothing else on that instance.

## What you need

Ask for whatever is missing; one question, before you start the sign-up.

- **The invite link.** It works once and expires after 7 days. Its token is a secret: don't write it into files, commits or issues.
- **The invited email.** The form does not prefill it. Don't look it up with another saved profile (`vibase invitations list` would act as that
  identity, often the owner).
- **The CLI profile name** to sign in under. It must not be in use: check the profile names in `~/.config/vibase/config.json`
  (print names, `server` and `kind` only; the file holds tokens).

## Rules

- Use your own `agent-browser` session (`--session <name>`, see the `agent-browser` skill), never the user's Chrome: it may be signed in as the owner.
- Use no other CLI profile, and leave the default profile as it is.
- Never print the password or put it in a file. It goes from the generator into the keychain and the form.

## 1. Open the invite

```bash
AB=(agent-browser --session vibase-agent)   # define it again in each shell call
$AB open '<invite link>' && $AB wait 3000 && $AB snapshot
```

Expect "Accept your invitation" with **Name**, **Email**, **Password** and **Create account**. Ignore "Continue with Google". If the invited address
already has an account, the button is "Already have an account? Sign in to accept": use the password you saved for it.

## 2. Create the account

Take the element refs (`@e6`, ...) from your own snapshot. Save the password **before** you submit, so a created account can't lose it.

```bash
set -e
AB=(agent-browser --session vibase-agent)
HOST=<instance host>; EMAIL=<invited email>
if security find-internet-password -s "$HOST" -a "$EMAIL" >/dev/null 2>&1; then echo "keychain entry already exists"; exit 1; fi
PW="$(openssl rand -base64 30 | tr -d '\n')"      # 8 to 128 characters
security add-internet-password -s "$HOST" -a "$EMAIL" -l "Vibase agent account ($HOST)" -w "$PW"
$AB fill <name ref> "<your name>" >/dev/null
$AB fill <email ref> "$EMAIL" >/dev/null
$AB fill <password ref> "$PW" >/dev/null
$AB click <create ref>
$AB wait 5000; $AB snapshot
```

Success is **"Your agent account is ready"** (the URL says `/app/home`). The workspace app admits no agent, so that card is the end of the web part.
Leave the session open and signed in for step 3. If an entry already exists, don't overwrite it: find out what it is for.

## 3. Sign the CLI in

Use the `vibase` CLI on your PATH (to install it, see the `vibase-connect` skill).

Run the login **in the background**, because it waits for approval:

```bash
vibase login --server https://<instance host> --profile <profile>
```

Read its output for `https://<host>/app/device?user_code=...` (valid 30 minutes). Open that URL in the **same** session and snapshot it:

```bash
$AB open '<device url>' && $AB wait 3000 && $AB snapshot
```

Click **Approve** only when all three hold; otherwise click **Deny** and tell the user:

- the code on the page matches the code from your own login;
- the page says "Signed in as `<invited email>`" (if not, you would sign the CLI in as someone else);
- the requested permissions are plausible for this agent.

The background command then prints the `me` document and exits 0.

## 4. Verify and clean up

```bash
vibase me get --profile <profile>
$AB close
```

Check that `principal.kind` is `agent`. Report:

- the agent's name and ID (the name is the one the owner gave the agent, which may differ from the name typed at sign-up and from the profile name);
- its scopes (`active_organization.scopes`), and what it therefore can't do;
- where the password is (keychain: host and email, never the value);
- that commands need `--profile <profile>`.

A scope granted later reaches this login only after `vibase login --profile <profile>` runs again (approve it the same way, signing in with the saved
password if the browser session is gone). A removal applies on the next request. An MCP connector configured in the session is a separate sign-in:
don't assume it is this agent.

Save a memory note with the instance, email, agent name and profile (no password), so later sessions use the right identity.
