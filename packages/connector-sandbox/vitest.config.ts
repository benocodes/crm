// `pnpm -C packages/connector-sandbox test`: the shared engine-neutral project (the kit is plain TypeScript, no Cloudflare modules).
import { defineConfig } from 'vitest/config'
import { engineNeutralProject } from '../../vitest.projects.ts'

export default defineConfig({ test: { maxWorkers: 1, projects: [engineNeutralProject] } })
