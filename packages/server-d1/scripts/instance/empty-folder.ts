// What counts as an empty folder for `init` ([[DX956]] D7): create-next-app's `isFolderEmpty` list as read on 2026-12-09 (vercel/next.js, packages/create-next-app/helpers/is-folder-empty.ts,
// MIT licence, copied with attribution), plus `README.md` (a new GitHub repository is created with one; the current upstream list dropped it).
import { readdirSync } from 'node:fs'
import { AGENTS_FILE, CLAUDE_FILE } from './agent-files.js'

const VALID_FILES = new Set([
  '.DS_Store',
  '.git',
  '.gitattributes',
  '.gitignore',
  '.gitlab-ci.yml',
  '.hg',
  '.hgcheck',
  '.hgignore',
  '.idea',
  '.npmignore',
  '.travis.yml',
  'LICENSE',
  'Thumbs.db',
  'docs',
  'mkdocs.yml',
  'npm-debug.log',
  'yarn-debug.log',
  'yarn-error.log',
  'yarnrc.yml',
  '.yarn',
  '.claude',
  '.cursor',
  '.vscode',
  '.zed',
  'README.md',
  // [[DX958]] D5: an agent's files may be there first; `init` keeps them as they are.
  AGENTS_FILE,
  CLAUDE_FILE,
])

/** The entries of `dir` that make it not empty, sorted (`*.iml` files are fine). A folder that cannot be read has none to name: the later write says why. */
export function folderConflicts(dir: string): string[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names.filter((n) => !VALID_FILES.has(n) && !/\.iml$/.test(n)).sort()
}
