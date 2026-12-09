import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error plain .mjs without types
import {
  checkTemplatePin,
  publishLines,
  releaseDir,
  replaceContents,
  templateLines,
  verifyListed,
} from './prepare-release-lib.mjs'

const SCRIPT = new URL('./publish-template.mjs', import.meta.url).pathname
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pt-test-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const stage = (root: string, pin: string, extra: Record<string, string> = {}) => {
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { '@vibase/server-d1': pin } }))
  for (const [f, c] of Object.entries(extra)) {
    mkdirSync(join(root, f, '..'), { recursive: true })
    writeFileSync(join(root, f), c)
  }
}

/** A release folder as prepare-release leaves it: vibase-template-<v>.tgz and a SHA256SUMS that lists it. */
const release = (root: string, version: string, pin: string, extra: Record<string, string> = {}) => {
  const tpl = join(root, 'tpl-src')
  stage(tpl, pin, extra)
  const rel = join(root, 'rel')
  mkdirSync(rel, { recursive: true })
  const tgz = join(rel, `vibase-template-${version}.tgz`)
  execFileSync('tar', ['-czf', tgz, '-C', tpl, '.'])
  const sum = createHash('sha256').update(readFileSync(tgz)).digest('hex')
  writeFileSync(join(rel, 'SHA256SUMS'), `${sum}  vibase-template-${version}.tgz\n`)
  return rel
}

describe('closing lines', () => {
  it('end with the template step, after the publish lines, naming the command and the order', () => {
    const lines = [...publishLines('1.2.3'), ...templateLines('1.2.3')]
    expect(lines.at(-2)).toContain('pnpm publish-template 1.2.3')
    expect(lines.join('\n')).not.toContain('release:build')
    expect(lines.at(-1)).toContain('after the publish, never before')
    expect(lines.findIndex((l: string) => l.includes('publish-template'))).toBeGreaterThan(
      lines.findIndex((l: string) => l.includes('vibase-cli-1.2.3.tgz')),
    )
  })
})

describe('checkTemplatePin', () => {
  it('accepts the exact pin and refuses another, a missing one and a missing file', () => {
    stage(dir, '1.2.3')
    expect(() => checkTemplatePin(dir, '1.2.3')).not.toThrow()
    expect(() => checkTemplatePin(dir, '1.2.4')).toThrow(/pins @vibase\/server-d1 at 1\.2\.3, not 1\.2\.4/)
    expect(() => checkTemplatePin(join(dir, 'none'), '1.2.3')).toThrow(/missing/)
  })
})

describe('release folder', () => {
  it('releaseDir is the folder prepare-release downloads to', () => {
    expect(releaseDir('1.2.3', '/r')).toBe('/r/vibase-v1.2.3')
  })
  it('verifyListed accepts a listed, matching tarball and refuses a tampered, unlisted or missing one', () => {
    const rel = release(dir, '1.2.3', '1.2.3')
    const name = 'vibase-template-1.2.3.tgz'
    expect(() => verifyListed(rel, name)).not.toThrow()
    expect(() => verifyListed(rel, 'other.tgz')).toThrow(/not listed/)
    writeFileSync(join(rel, name), 'tampered')
    expect(() => verifyListed(rel, name)).toThrow(/does not match/)
    rmSync(join(rel, name))
    expect(() => verifyListed(rel, name)).toThrow(/missing/)
  })
})

describe('replaceContents', () => {
  it('copies every template file, drops stale ones and keeps .git', () => {
    const repo = join(dir, 'repo')
    const tpl = join(dir, 'tpl')
    stage(repo, '1.0.0', { '.git/HEAD': 'ref', 'old.txt': 'x', 'sub/old.txt': 'x' })
    stage(tpl, '1.2.3', { 'vibase.json': '{}', 'deep/new.txt': 'n' })
    replaceContents(repo, tpl)
    expect(readdirSync(repo).sort()).toEqual(['.git', 'deep', 'package.json', 'vibase.json'])
    expect(readFileSync(join(repo, 'deep/new.txt'), 'utf8')).toBe('n')
    expect(readFileSync(join(repo, '.git/HEAD'), 'utf8')).toBe('ref')
  })
})

describe('publish-template against a local bare repo', () => {
  const sh = (cwd: string, ...a: string[]) => spawnSync('git', a, { cwd, encoding: 'utf8' })
  const setup = (npmVersion: string) => {
    const bare = join(dir, 'bare.git')
    sh(dir, 'init', '--bare', '-b', 'main', bare)
    const seed = join(dir, 'seed')
    stage(seed, '1.0.0', { 'old.txt': 'x' })
    sh(seed, 'init', '-b', 'main')
    sh(seed, 'add', '-A')
    sh(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init')
    sh(seed, 'push', bare, 'main')
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho ${npmVersion}\n`)
    chmodSync(join(bin, 'npm'), 0o755)
    return {
      bare,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    }
  }
  const run = (env: NodeJS.ProcessEnv, ...a: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...a], { env, encoding: 'utf8' })
  const subject = (bare: string) => sh(bare, 'log', '-1', '--format=%s', 'main').stdout.trim()

  it('refuses when the version is not on npm', () => {
    const { bare, env } = setup('')
    const r = run(env, '1.2.3', '--from', release(dir, '1.2.3', '1.2.3'), '--repo', bare)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('is not on npm')
    expect(subject(bare)).toBe('init')
  })

  it('refuses when the staged template pins another version', () => {
    const { bare, env } = setup('1.2.3')
    const r = run(env, '1.2.3', '--from', release(dir, '1.2.3', '1.2.2'), '--repo', bare)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('not 1.2.3')
  })

  it('refuses a tarball that does not match SHA256SUMS', () => {
    const { bare, env } = setup('1.2.3')
    const rel = release(dir, '1.2.3', '1.2.3')
    writeFileSync(join(rel, 'vibase-template-1.2.3.tgz'), 'tampered')
    const r = run(env, '1.2.3', '--from', rel, '--repo', bare)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('does not match SHA256SUMS')
    expect(subject(bare)).toBe('init')
  })

  it('--dry-run shows the diff and pushes nothing; a real run commits and pushes', () => {
    const { bare, env } = setup('1.2.3')
    const rel = release(dir, '1.2.3', '1.2.3', { 'vibase.json': '{}' })
    const dry = run(env, '1.2.3', '--dry-run', '--from', rel, '--repo', bare)
    expect(dry.status).toBe(0)
    expect(dry.stdout).toContain('vibase.json')
    expect(subject(bare)).toBe('init')
    const real = run(env, '1.2.3', '--from', rel, '--repo', bare)
    expect(real.status).toBe(0)
    expect(subject(bare)).toBe('chore: vibase 1.2.3')
    expect(sh(bare, 'ls-tree', '--name-only', 'main').stdout.split('\n').filter(Boolean).sort()).toEqual([
      'package.json',
      'vibase.json',
    ])
  })
})
