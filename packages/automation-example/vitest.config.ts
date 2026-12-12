// `pnpm -C packages/automation-example test`: the engine-neutral project with `cloudflare:*` resolved to `@vibase/automation`'s test stubs, which Node cannot load itself (DX991 D9).
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { engineNeutralProject } from '../../vitest.projects.ts'

const stub = (name: string) => fileURLToPath(new URL(`../automation/test/${name}`, import.meta.url))

export default defineConfig({
  test: {
    maxWorkers: 1,
    projects: [
      {
        ...engineNeutralProject,
        test: { ...engineNeutralProject.test, include: ['**/test/**/*.test.ts'], exclude: ['**/node_modules/**'] },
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
