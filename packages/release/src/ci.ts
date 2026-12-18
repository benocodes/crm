// The CI side of the release ([[OPS237]] P1, P2): the tag check and the release-asset list, called by `.github/workflows/release.yml` through `scripts/ci.ts`.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ReleaseRefusal } from './errors.js'

export type TagDecision = { mode: 'build-only' } | { mode: 'release'; tag: string }

const SEMVER_TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * What a run is: a dispatch on a branch builds only; a run on a tag must be `v<version>` exactly (D1's version: the fixed group of `packages/cli`, `packages/server-d1`, `packages/sdk`, `packages/automation` and `packages/connector`) or it refuses,
 * naming both, before the gate runs. The workflow's release job runs only after this has returned `release`.
 */
export function decideTag(run: { refType?: string; refName?: string }, version: string): TagDecision {
  if (run.refType !== 'tag') return { mode: 'build-only' }
  const tag = run.refName ?? ''
  if (!SEMVER_TAG.test(tag))
    throw new ReleaseRefusal(
      `the tag ${JSON.stringify(tag)} is not v<semver>; the release version is ${version}, so the tag must be v${version}`,
    )
  if (tag !== `v${version}`)
    throw new ReleaseRefusal(
      `the tag ${tag} does not match the release version ${version} (packages/cli, packages/server-d1, packages/sdk, packages/automation, packages/connector and packages/connector-sandbox package.json): the tag must be v${version}`,
    )
  return { mode: 'release', tag }
}

/** The eight files a release carries, as paths in `dist`: the six package tarballs, the template tarball ([[OPS784]] P5) and `SHA256SUMS` for this version. Anything missing or extra in `dist` refuses, naming it. */
export function releaseAssets(dist: string, version: string): string[] {
  const want = [
    `vibase-cli-${version}.tgz`,
    `vibase-server-d1-${version}.tgz`,
    `vibase-sdk-${version}.tgz`,
    `vibase-automation-${version}.tgz`,
    `vibase-connector-${version}.tgz`,
    `vibase-connector-sandbox-${version}.tgz`,
    `vibase-template-${version}.tgz`,
    'SHA256SUMS',
  ]
  // [[OPS784]] P5: `release:build` also leaves the staged template directory beside the tarballs (the tarball is the asset); a directory of that name is accepted here and never returned.
  const found = existsSync(dist)
    ? readdirSync(dist, { withFileTypes: true })
        .filter((e) => !(e.name === 'template' && e.isDirectory()))
        .map((e) => e.name)
    : []
  const problems = [
    ...want.filter((f) => !found.includes(f)).map((f) => `${f} is missing`),
    ...found.filter((f) => !want.includes(f)).map((f) => `${f} is extra`),
  ]
  if (problems.length)
    throw new ReleaseRefusal(`${dist} does not hold exactly the release assets of ${version}: ${problems.join('; ')}`)
  return want.map((f) => join(dist, f))
}
