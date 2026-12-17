---
title: Install from a release tarball
description: Make an instance folder from a release's tarball, after checking it against the release's checksums.
---

Use this when you want to install a release file instead of fetching the package from npm.

Versions are listed on the repository's Releases page; each release carries three tarballs (CLI, server and SDK) and a `SHA256SUMS` file. Download them and check the checksums first (`sha256sum -c SHA256SUMS`, or `shasum -a 256 -c SHA256SUMS` on macOS). Then, in an empty folder for the instance, run `init` from the tarball and pin the folder to it:

```bash
mkdir my-crm && cd my-crm
npx --package ./vibase-server-d1-<version>.tgz vibase-server init --package ./vibase-server-d1-<version>.tgz
npx vibase-server --version
```

The `--package` flag is written to the folder's `package.json` as given, so the folder depends on the tarball instead of a version from npm. Everything else works as in [Deploy with the CLI](/deployment/self-hosting/): the folder's pinned package is the version that deploys. The command line client, `vibase-cli-<version>.tgz`, installs with `npm install -g ./vibase-cli-<version>.tgz`.
