// What `release:check` requires of the installed `vibase-server --help` ([[OPS249]] D13, [[OPS307]]): each command's usage line, as a pure function a test can run against the real help text.
// The check itself runs the installed bin; the needles live here so a unit test sees them without a tarball.
export const SERVER_HELP_NEEDLES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  {
    name: 'init [--env <name>] [--api-host <host> | --workers-dev] ...',
    pattern: /vibase-server init \[--env <name>\] \[--api-host <host> \| --workers-dev\]/,
  },
  { name: 'status [--secrets-file <path>]', pattern: /vibase-server status \[--secrets-file <path>\]/ },
  {
    name: 'init --worker <name> ... [--schema <path>] [--dry-run] [--yes]',
    pattern: /vibase-server init --worker <name> \[--env <name>\] \[--schema <path>\][^\n]*\[--dry-run\] \[--yes\]/,
  },
  {
    name: 'deploy [--dry-run] [--yes] [--prune] ... [--allow-dirty]',
    pattern: /vibase-server deploy \[--dry-run\] \[--yes\] \[--prune\][^\n]*\[--allow-dirty\]/,
  },
  {
    name: 'upgrade [--dry-run] [--yes] [--prune] (no --rollback)',
    pattern: /vibase-server upgrade \[--dry-run\] \[--yes\] \[--prune\](?! \[--rollback\])/,
  },
  {
    name: 'redeploy [--dry-run] [--yes] [--schema <path>] [--prune]',
    pattern: /vibase-server redeploy \[--dry-run\] \[--yes\] \[--schema <path>\] \[--prune\]/,
  },
  {
    name: 'setup [--api-host <host> | --workers-dev] ... [--dry-run] [--yes]',
    pattern: /vibase-server setup \[--api-host <host> \| --workers-dev\][^\n]*\n[^\n]*\[--dry-run\] \[--yes\]/,
  },
  {
    name: 'change-host --api-host <host> [--dry-run] [--yes]',
    pattern: /vibase-server change-host --api-host <host> \[--dry-run\] \[--yes\]/,
  },
  {
    name: 'init writes vibase.json, the empty schema file and the secrets file',
    pattern: /Writes a new instance's vibase\.json and an empty vibase\.schema\.json/,
  },
  {
    name: 'owner-reset [--email <owner>] [--dry-run] [--yes]',
    pattern: /vibase-server owner-reset \[--email <owner>\] \[--dry-run\] \[--yes\]/,
  },
  {
    name: 'button-install [--config <path>] [--dry-run]',
    pattern: /vibase-server button-install \[--config <path>\] \[--dry-run\]/,
  },
  {
    name: 'automations deploy [<name>...] [--prune] [--dry-run] [--yes]',
    pattern: /vibase-server automations deploy \[<name>\.\.\.\] \[--prune\] \[--dry-run\] \[--yes\]/,
  },
  {
    name: 'automations remove <name> [--dry-run] [--yes]',
    pattern: /vibase-server automations remove <name> \[--dry-run\] \[--yes\]/,
  },
  {
    name: 'the dirty-tree guard: --allow-dirty is explained',
    pattern: /uncommitted changes[^\n]*--allow-dirty/,
  },
  { name: 'the shared proceed? [Y/n] line', pattern: /proceed\? \[Y\/n\]/ },
]

/** [[OPS493]] D7: what the help must not say any more. */
export const SERVER_HELP_FORBIDDEN: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'no CONFIRM_REMOTE', pattern: /CONFIRM_REMOTE/ },
  { name: 'no "No prompts"', pattern: /No prompts/ },
  { name: 'no link command ([[DX944]]: init --worker replaced it)', pattern: /vibase-server link\b/ },
]

/** The usage lines the help text lacks, by name. */
export function serverHelpProblems(help: string): string[] {
  return [
    ...SERVER_HELP_NEEDLES.filter((n) => !n.pattern.test(help)).map((n) => n.name),
    ...SERVER_HELP_FORBIDDEN.filter((n) => n.pattern.test(help)).map((n) => n.name),
  ]
}
