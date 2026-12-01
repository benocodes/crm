# @vibase/release

The product release ([[OPS210]]): the one product version (the fixed changesets group of `packages/cli`, `packages/server-d1` and `packages/sdk`, not this package), the build of the three published packages and the check that proves they run outside the repo.

- `pnpm release:build [--allow-dirty]` writes `dist/vibase-cli-<version>.tgz` (`@vibase/cli`), `dist/vibase-server-d1-<version>.tgz` (`@vibase/server-d1`), `dist/vibase-sdk-<version>.tgz` (`@vibase/sdk`) and one `dist/SHA256SUMS`. Nothing is published. The SDK is compiled by `buildSdk` (`src/sdk-build.ts`) with the SDK's own pinned TypeScript 5.9.3, not this package's 7.x.
- `pnpm release:check [<cli tarball> <server tarball> <sdk tarball>]` (no arguments, or all three; any other count prints the usage line and exits 2) verifies, scans and installs each tarball into its own empty directory and runs it. For the SDK that means: installed alone (nothing else in `node_modules`), both `exports` entries resolved, imported with Node and called once through a stub `fetch`, and a consumer file typechecked with TypeScript 5.9.3 under `NodeNext`/`NodeNext` and `ESNext`/`Bundler` (`skipLibCheck: false`, with `@ts-expect-error` lines that must stay errors). The steps live in `src/sdk-check.ts`.
- `template/` is the Deploy to Cloudflare button's template source ([[OPS241]] D10, [[OPS784]]): five files, not a workspace package, `@vibase/server-d1` pinned at `0.0.0` (no release has it). `release:build` stages it to `dist/template/` with the pin set to the release version (`src/template.ts`); it is not a release asset. `release:check` requires `template/` beside the server tarball, checks it with the source's rules, installs it outside the repo and runs `npm run deploy` without the Cloudflare variables (exit 2). The user publishes the public template repo by copying `dist/template/` into it and filling `TEMPLATE_REPO` in its README.
- the root `README.md` is the published `@vibase/cli` README (staged by `release:build`, never copied into `packages/cli`) and `templates/server-d1-README.md` is the `@vibase/server-d1` one, `packages/sdk/README.md` is the `@vibase/sdk` one; the three published `package.json`s are generated in `src/stage.ts`. Workspace names stay `@vibase/*`.

## Releasing (maintainers; [[OPS210]] D19, D24, D25)

Versions come from `@changesets/cli`: `@vibase/cli`, `@vibase/server-d1` and `@vibase/sdk` are one `fixed` group (`.changeset/config.json`) and always carry the same version. Nothing here publishes by itself.

1. A pull request that changes what a published package ships adds a changeset: `pnpm changeset` (choose any of the three; the group bumps together; `0.x`: a breaking change is a minor).
2. On push to `main`, `.github/workflows/version.yml` opens or updates the **Version Packages** pull request (the three `package.json` versions and `CHANGELOG.md`s). It never publishes. The repository setting "Allow GitHub Actions to create and approve pull requests" must be on.
3. A person merges that pull request.
4. A person pushes the tag `v<version>` (exactly the new version; a prerelease such as `v0.2.0-rc.0` is accepted when the version equals it). `.github/workflows/release.yml` checks the tag against the version, runs the gate, `release:build` and `release:check`, and creates a **draft** GitHub Release with the three tarballs and `SHA256SUMS`. A mismatched tag fails before the gate; an existing release is never replaced.
5. A person checks the tarballs against `SHA256SUMS`, runs `npm publish` for `@vibase/sdk`, then `@vibase/server-d1`, then `@vibase/cli` from the tarballs, and publishes the draft. No workflow does 5; there is no npm token in the repository, and the workspace packages are `private` so `changeset publish` would publish nothing.

`release.yml` also runs on `workflow_dispatch` (build and upload the tarballs as a workflow artifact for 7 days, no release). `pnpm release:ci tag|assets` are its two checks.
