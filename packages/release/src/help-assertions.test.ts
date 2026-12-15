// [[OPS1047]] group 7: the help `release:check` requires names `deploy` and the dirty-tree guard's flag. The help is the real one, from the server package.
import { describe, expect, it } from 'vitest'
import { INSTANCE_HELP } from '../../server-d1/scripts/instance/main.js'
import { serverHelpProblems } from './help-assertions.js'

describe('group 7: serverHelpProblems on the deploy help', () => {
  it('passes the real help', () => {
    expect(serverHelpProblems(INSTANCE_HELP)).toEqual([])
  })
  it('fails without the deploy usage line', () => {
    const help = INSTANCE_HELP.replace('vibase-server deploy [--dry-run]', 'vibase-server nodeploy [--dry-run]')
    expect(serverHelpProblems(help)).toEqual(['deploy [--dry-run] [--yes] [--prune] ... [--allow-dirty]'])
  })
  it('fails when --allow-dirty is dropped from the deploy usage line', () => {
    const help = INSTANCE_HELP.replace(
      '--discard-drift] [--allow-dirty] [--secrets-file <path>]\n      Makes',
      '--discard-drift] [--secrets-file <path>]\n      Makes',
    )
    expect(serverHelpProblems(help)).toContain('deploy [--dry-run] [--yes] [--prune] ... [--allow-dirty]')
  })
  it('fails when the guard is not explained', () => {
    const help = INSTANCE_HELP.replaceAll('uncommitted changes', 'unsaved changes')
    expect(serverHelpProblems(help)).toEqual(['the dirty-tree guard: --allow-dirty is explained'])
  })
})
