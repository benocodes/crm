// The agent's entry point in an instance folder ([[DX958]] D5): `AGENTS.md` and a one-line `CLAUDE.md`, written once by `init` through the folder writer, never rewritten by any command. The only module that names them.
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createFileExclusive } from './settings.js'

export const AGENTS_FILE = 'AGENTS.md'
export const CLAUDE_FILE = 'CLAUDE.md'
/** The public skills `AGENTS.md` points at; each is `skills/<name>/` in the repository and ships in the server package ([[DX958]] D3). */
export const AGENT_SKILLS = ['vibase-crm', 'vibase-connect', 'vibase-build-app', 'vibase-schema'] as const

/** Static on purpose: no instance name, host or version (those are in `vibase.json` and `package.json`), so nothing in it goes stale. */
export const AGENTS_MD = `# Working in this folder

This folder is a Vibase CRM instance, managed from git. \`vibase.json\` names the instance (its API host),
\`vibase.schema.json\` declares its custom objects and fields, and \`package.json\` pins the server version. Commit your changes.

## Working with the CRM's data

Use the \`vibase\` CLI from inside this folder, with no \`--server\`: it reaches this instance under the login this machine
holds for it (the person's own, unless they chose another). Start with \`vibase me get\` and \`vibase schema get\`.

Read the skills in \`.agents/skills/\` (Claude Code: \`.claude/skills/\`) before you act: \`${AGENT_SKILLS[0]}\` before reading or changing records,
\`${AGENT_SKILLS[1]}\` for access, \`${AGENT_SKILLS[2]}\` for an app on the instance.

If \`vibase\` is not installed, run \`npm i -g @vibase/cli\`. If it says there is no credential, ask the person to run
\`vibase login\` in this folder; never sign in for them.

## Changing the instance

Edit \`vibase.schema.json\` (read \`${AGENT_SKILLS[3]}\` first) or the version in \`package.json\`, commit it, then run \`npx vibase-server deploy\` (\`upgrade\` and \`redeploy\` still work),
only when the person asks for that change: these deploy to their Cloudflare account. Without a Cloudflare token on this
machine or in \`.env\` they refuse; do not look for one. They also refuse a folder with uncommitted changes: commit first; never add \`--allow-dirty\` unless the person asks to deploy that exact state.
An automation is a file in \`automations/\`: \`npx vibase-server deploy\`, \`redeploy\` and \`upgrade\` deploy the folder's automations too (\`--prune\` takes down one whose file is gone); \`automations deploy\` deploys them all alone (the folder is one Worker) and \`automations remove <name>\` takes one down; run any of them only when the person asks.

## Never

- Read, print or copy \`.env\` or the machine's secrets file, or commit \`.env\`.
- Edit \`wrangler.jsonc\` (it is generated).
- Hand-edit \`.agents/skills/\`, \`.claude/skills/\` or \`skills-lock.json\` (the next install replaces them).
`
export const CLAUDE_MD = `@${AGENTS_FILE}\n`

const FILES: readonly [string, string][] = [
  [AGENTS_FILE, AGENTS_MD],
  [CLAUDE_FILE, CLAUDE_MD],
]

/** The agent files `init` would write in `dir`: a file of either name that is already there is the person's and stays. */
export const agentFilesToWrite = (dir: string): string[] =>
  FILES.map(([n]) => n).filter((n) => !existsSync(join(dir, n)))

/** Creates the missing agent files (never over an existing one); returns what removes the ones it made. */
export function writeAgentFiles(dir: string): () => void {
  const made: string[] = []
  const undo = () => made.reverse().forEach((p) => rmSync(p, { force: true }))
  try {
    for (const [name, text] of FILES) {
      const path = join(dir, name)
      if (existsSync(path)) continue
      createFileExclusive(path, text)
      made.push(path)
    }
  } catch (e) {
    undo()
    throw e
  }
  return undo
}
