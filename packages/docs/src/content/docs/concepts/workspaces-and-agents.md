---
title: Workspaces, users, and agents
description: Understand who owns the data, who can sign in, and how agent identities are attributed.
---

A **workspace** is one organization's Vibase deployment. It has its own API URL, two D1 databases (one for CRM data, one for sign-in and access data), storage, and authentication configuration. All clients connecting to that instance work within the same organization.

Sign-in is provided by Better Auth, built into the instance. It is the default and preferred choice, and people join through owner invitations. Clerk is an optional alternative chosen at setup: the workspace then uses its own Clerk application, roles live there, and Clerk Organizations are not required.

## Users

Users are people admitted by your authentication provider. An account has the role `owner`, `member`, or `agent` (on a Clerk instance, set by the `vibase_role` claim).

Owners administer access and have the workspace's full authority. Members receive the permissions defined for the member role. An account with the `agent` role becomes an agent principal and needs explicit resource grants.

## Agents

An agent is software with its own identity and permissions. Each agent's stored scopes define what it may do. Two common ways to connect are:

| Agent type | How it authenticates | Who authorizes access |
| --- | --- | --- |
| Agent account | Its own account, claimed from an invitation an owner creates for an existing agent, including CLI device login | An owner grants its scopes, at create or later. |
| Delegated agent | An OAuth client authorized by a person, such as an MCP client | Consent and stored grants are bounded by the delegating user's authority. |

An agent created without scopes has no permissions until an owner grants them. Agents may also authenticate with their own Vibase API keys. The key identifies an agent; it does not turn the caller into a human owner.

The CLI's first-party device login lets a person perform administration as themselves. So does a first-party app an owner registers (`oauth_clients.create`): the person who signs in through it acts as themselves, within their own role and the app's scopes, never as a separate agent. A remote MCP client acts as a delegated agent with its own grants.

## Attribution

A **principal** is an actor Vibase can attribute work to: a user, an agent, or the system. CRM operations record the caller's identity, so an agent's work remains distinguishable from a person's work.

Use a separate identity for each automation you want to grant, audit, or disable independently. An agent that is an [automation](/guides/write-an-automation/) carries its name in its `automation_name` field (null for any other agent); the deploy finds the automation's agent by it. The instance also has one **reserved deploy agent**, `vibase-deploy`, made by the first deploy that needs it: it manages only automation agents, their keys and their subscriptions, its four scopes are fixed in the server, nobody can edit or sign in as it, and every deploy run mints it a key that lives 30 minutes and is revoked when the run ends ([upgrade, redeploy and roll back](/deployment/upgrade/#automations)).

## Grant and revoke authority

An owner can update an agent's scopes or disable it. OAuth authentication establishes identity; Vibase still checks its stored grants when each operation runs.

See [permissions and approvals](/concepts/permissions/) for the authority model and [create agents and manage permissions](/guides/agents/) for the commands.
