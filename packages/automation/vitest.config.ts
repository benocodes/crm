// `pnpm -C packages/automation test`: the shared engine-neutral project with `cloudflare:*` resolved to the test stubs (`test/cloudflare-*.ts`),
// since Node cannot load those specifiers. The alias is test-only: nothing the package ships reads it (DX991 D8).
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { engineNeutralProject } from '../../vitest.projects.ts'

const stub = (name: string) => fileURLToPath(new URL(`./test/${name}`, import.meta.url))

export default defineConfig({
  test: {
    maxWorkers: 1,
    projects: [
      {
        ...engineNeutralProject,
        resolve: {
          alias: [
            { find: 'cloudflare:workers', replacement: stub('cloudflare-workers.ts') },
            { find: 'cloudflare:workflows', replacement: stub('cloudflare-workflows.ts') },
          ],
        },
      },
    ],
  },
})
