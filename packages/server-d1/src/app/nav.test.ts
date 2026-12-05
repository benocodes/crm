import { describe, expect, it } from 'vitest'
import { NAV, visibleNav, type NavRow } from './nav.js'

// [[UI460]] D7, D8 (group 5): the sidebar is a table whose rows are added with their pages and shown by `visible(ctx)` over { provider, scopes }.
const CTXS = [
  { provider: 'clerk', scopes: [] as string[], role: 'member' },
  { provider: 'better-auth', scopes: [] as string[], role: 'member' },
  { provider: null, scopes: [] as string[], role: 'member' },
  { provider: 'better-auth', scopes: ['connections:read'], role: 'member' },
]

describe('NAV', () => {
  it('has the Home row first, to /home, and it is visible for every context, including no scopes', () => {
    expect(NAV[0]).toMatchObject({ label: 'Home', href: '/app/home' })
    for (const ctx of CTXS) expect(visibleNav(NAV, ctx).map((e) => e.label)).toContain('Home')
  })

  it('Home carries an icon and the entry is a link to its path', () => {
    const [home] = visibleNav(NAV, CTXS[0]!)
    expect(home).toMatchObject({ label: 'Home', href: '/app/home' })
    expect(home).not.toHaveProperty('current') // the router's location marks the current row, not the table
    expect(home!.icon).toBeDefined()
  })
})

describe('visible(ctx) on rows other than Home', () => {
  const rows: NavRow[] = [
    { label: 'Home', href: '/app/home' },
    { label: 'Accounts', href: '/app/accounts', visible: (ctx) => ctx.scopes.includes('connections:read') },
    { label: 'Clerk only', href: '/clerk-only', visible: (ctx) => ctx.provider === 'clerk' },
  ]
  const labels = (ctx: (typeof CTXS)[number]) => visibleNav(rows, ctx).map((e) => e.label)
  it('a row needing connections:read is hidden without it and shown with it', () => {
    expect(labels(CTXS[1]!)).not.toContain('Accounts')
    expect(labels(CTXS[3]!)).toContain('Accounts')
  })
  it('a row gated on provider is shown for that provider only', () => {
    expect(labels(CTXS[0]!)).toContain('Clerk only')
    expect(labels(CTXS[1]!)).not.toContain('Clerk only')
    expect(labels(CTXS[2]!)).not.toContain('Clerk only')
  })
})

// [[UI467]] D1, D12 (group 4): the Connected accounts row.
describe('the Connected accounts row', () => {
  const labels = (ctx: (typeof CTXS)[number]) => visibleNav(NAV, ctx).map((e) => e.label)
  it('follows Home, links to /accounts with an icon, and shows only with connections:read', () => {
    expect(NAV[1]).toMatchObject({ label: 'Connected accounts', href: '/app/accounts' })
    expect(NAV[1]!.icon).toBeDefined()
    for (const ctx of CTXS.slice(0, 3)) expect(labels(ctx)).not.toContain('Connected accounts')
    expect(labels(CTXS[3]!)).toEqual(['Home', 'Connected accounts'])
    expect(labels({ provider: 'clerk', scopes: ['connections:write'], role: 'member' })).not.toContain(
      'Connected accounts',
    )
  })
})

// [[UI459]] D1, D8 (group 4): the Agents row.
describe('the Agents row', () => {
  const labels = (scopes: string[]) =>
    visibleNav(NAV, { provider: 'better-auth', scopes, role: 'member' }).map((e) => e.label)
  it('follows Connected accounts, links to /agents with an icon, and shows only with agents:read', () => {
    const i = NAV.findIndex((r) => r.label === 'Agents')
    expect(i).toBe(NAV.findIndex((r) => r.label === 'Connected accounts') + 1)
    expect(NAV[i]).toMatchObject({ label: 'Agents', href: '/app/agents' })
    expect(NAV[i]!.icon).toBeDefined()
    expect(labels([])).not.toContain('Agents')
    expect(labels(['agents:write', 'connections:read'])).not.toContain('Agents')
    expect(labels(['agents:read'])).toContain('Agents')
  })
})

// [[CORE880]] group 1 (880.3): the Erasures row, shown by the workspace role and not by a scope.
describe('the Erasures row', () => {
  const labels = (role: string, scopes: string[] = []) =>
    visibleNav(NAV, { provider: 'better-auth', scopes, role }).map((e) => e.label)
  it('is the last row, links to /app/erasures with an icon, and shows to an owner only', () => {
    expect(NAV.at(-1)).toMatchObject({ label: 'Erasures', href: '/app/erasures' })
    expect(NAV.at(-1)!.icon).toBeDefined()
    expect(labels('owner')).toContain('Erasures')
    for (const role of ['member', 'none'])
      expect(labels(role, ['contacts:read', 'contacts:write'])).not.toContain('Erasures')
  })
})
