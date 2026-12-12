# Vibase skills

Skills for people and agents who **use** a Vibase instance, in the [Agent Skills](https://agentskills.io/specification)
format. Install them with the [`skills` CLI](https://github.com/vercel-labs/skills):

```bash
npx skills add docs.vibase.ai                # from the docs site: pick from the list
npx skills add 'https://docs.vibase.ai#@vibase-crm'   # one skill
npx skills add benocodes/crm                 # from the repository
npx skills add benocodes/crm --skill vibase-crm
```

The docs build publishes this folder at `https://docs.vibase.ai/.well-known/agent-skills/index.json` (the Agent Skills
discovery format; `packages/docs/src/agent-skills.ts`), so a merge here is live on the site: nothing is copied.

Each skill is `skills/<name>/SKILL.md`; detail that is not always needed goes in the skill's `references/` folder.
`scripts/skills.test.ts` checks every skill against the spec and the rules below, in the gate. Check discovery with
`npx skills add . --list`.

Rules for writing them:

- Frontmatter: `name` (lowercase letters, digits and single hyphens, at most 64 characters, the folder's name) and
  `description` (what it does and when to use it, at most 1,024 characters). Optional: `compatibility` (what it
  needs to run: an OS, a CLI), `license`, `metadata`. It must parse as YAML: a `: ` inside an unquoted value breaks
  it, so rephrase or quote the value.
- `SKILL.md` under 500 lines.
- Say **Vibase**. Better Auth first, Clerk at most a footnote.
- Short. Teach how to *discover* (`vibase --help`, `schema get`, `/.well-known/vibase`), not a command list: the CLI and
  the instance describe themselves, so a list goes stale.
- Link to the docs as markdown (`https://docs.vibase.ai/<path>.md`, index at `https://docs.vibase.ai/llms.txt`) instead of copying them.
- Nothing internal to the people who build Vibase: no spec IDs, no paths into this repo, no named deployments.

| Skill | For | State |
|---|---|---|
| `vibase-connect` | an agent or person getting access to an instance (CLI login, API key, MCP, agent accounts) | draft |
| `vibase-crm` | an agent doing CRM work: discover, search before create, link, filter, aggregate, propose, run outreach campaigns | draft |
| `vibase-schema` | an agent or operator adding extension fields or custom objects in `vibase.schema.json`: where a fact belongs, names, object options (`taggable`), field kinds and options (`indexed`), refused changes, the redeploy | draft |
| `vibase-build-app` | a developer or coding agent building a dashboard or front end with `@vibase/sdk` and first-party OAuth | draft |
| `vibase-deploy` | an agent setting up a new instance for a person in their Cloudflare account (`vibase-server init`, `setup`), without touching the token or the owner link | draft |
| `vibase-claim-agent-invite` | an agent claiming its own agent account from an invite link, then signing the CLI in as that agent (macOS) | draft |

Next candidates: webhooks and forms.
