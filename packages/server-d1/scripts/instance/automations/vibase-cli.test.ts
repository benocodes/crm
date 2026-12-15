// [[DX992]] D2, reworked by [[AGT1043]] D8 / [[AGT1045]] group 5: the real runner of the `vibase` child process is the package's own `@vibase/cli`, resolved through its `package.json`'s `bin` from the package's folder: its stdout,
// stderr and exit status, the arguments, folder and environment it is given, a `vibase` on the PATH that is never run, and an unresolvable one said so.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, mkTmp } from '../test-kit.js'
import { vibaseBin, vibaseRunner } from './vibase-cli.js'

afterEach(cleanup)

/** A package folder whose `node_modules/@vibase/cli` declares `bin` (the workspace's `dist/vibase.js`, the published `cli/vibase.js`) and prints what it is run with. */
function packageWith(bin: string, source: string): string {
  const pkg = mkTmp('agt1045-pkg-')
  writeFileSync(join(pkg, 'package.json'), '{"name":"@vibase/server-d1","version":"0.0.0"}')
  const cli = join(pkg, 'node_modules', '@vibase', 'cli')
  mkdirSync(join(cli, bin.split('/').slice(0, -1).join('/')), { recursive: true })
  writeFileSync(
    join(cli, 'package.json'),
    JSON.stringify({ name: '@vibase/cli', version: '0.0.0', bin: { vibase: bin } }),
  )
  writeFileSync(join(cli, bin), source)
  return pkg
}
const ECHO = `console.log(process.cwd() + ' ' + process.env.SAY + ' ' + process.argv.slice(2).join(' '))
console.error('a notice')
process.exit(1)
`

describe.skipIf(process.platform === 'win32')('the package-own vibase runner', () => {
  it.each(['cli/vibase.js', './dist/vibase.js'])(
    'runs the bin the resolved package.json names (%s) with the arguments, folder and environment given',
    (bin) => {
      const pkg = packageWith(bin, ECHO)
      const cwd = mkTmp('agt1045-cwd-')
      const r = vibaseRunner(pkg)(['agents', 'get', 'x y'], { cwd, env: { PATH: '/usr/bin:/bin', SAY: 'hello' } })
      expect(r.status).toBe(1)
      expect(r.stdout.trim().endsWith(`${cwd.split('/').at(-1)} hello agents get x y`)).toBe(true)
      expect(r.stderr).toBe('a notice\n')
      expect(r.missing).toBeUndefined()
      expect(vibaseBin(pkg)).toMatch(/vibase\.js$/)
    },
  )

  it('never runs a vibase of the PATH, even one that is first on it', () => {
    const pkg = packageWith('cli/vibase.js', ECHO)
    const marker = join(mkTmp('agt1045-marker-'), 'ran')
    const bin = mkTmp('agt1045-bin-')
    writeFileSync(join(bin, 'vibase'), `#!/bin/sh\necho ran > ${marker}\nexit 97\n`)
    chmodSync(join(bin, 'vibase'), 0o755)
    const r = vibaseRunner(pkg)(['me', 'get'], {
      cwd: mkTmp('agt1045-cwd-'),
      env: { PATH: `${bin}:/usr/bin:/bin`, SAY: 'x' },
    })
    expect(r.status).toBe(1)
    expect(() => readFileSync(marker)).toThrow()
  })

  it('says the program is missing when the resolved @vibase/cli has no vibase bin (a package that cannot resolve it at all takes the same path: pnpm puts NODE_PATH on a test run, so only this form is tested)', () => {
    const noBin = mkTmp('agt1045-nobin-')
    writeFileSync(join(noBin, 'package.json'), '{"name":"x"}')
    mkdirSync(join(noBin, 'node_modules', '@vibase', 'cli'), { recursive: true })
    writeFileSync(join(noBin, 'node_modules', '@vibase', 'cli', 'package.json'), '{"name":"@vibase/cli"}')
    expect(vibaseRunner(noBin)(['me', 'get'], { cwd: noBin, env: {} }).missing).toBe(true)
  })

  it("resolves the workspace's own @vibase/cli from the server package (the dependency exists)", () => {
    const pkg = new URL('../../../', import.meta.url).pathname
    expect(vibaseBin(pkg)).toMatch(/packages\/cli\/.*vibase\.js$/)
  })
})
