// The browser claim's E2E ([[CORE733]], CORE742): Playwright against a local Worker (`pnpm dev`, wrangler --local) on `better-auth` whose organisation has NO owner and no invitation. Its own config because that
// initial state differs from every other script's. No Clerk, no `.env.dev`, no account, no network beyond localhost. Run by the tester, never by `pnpm test` or the gate; the recipe is in the spec file's header:
//   pnpm -C packages/server-d1 e2e:claim
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  testMatch: 'claim.e2e.ts',
  // Serial in one file: the steps share one fresh database.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 180_000,
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:8787',
    ...(process.env.E2E_BROWSER_CHANNEL ? { channel: process.env.E2E_BROWSER_CHANNEL } : {}),
  },
})
