// #916: the ActionMenu composite, a row's actions behind one button. The WAI-ARIA menu button pattern: a button with `aria-haspopup="menu"` and
// `aria-expanded`, a `menu` of `menuitem`s, arrow keys move between them, Escape closes it and returns focus to the button, a click outside
// closes it. A button item runs its `onClick` once the menu has closed; a link item is an `<a href>`; a destructive item is marked.
import axe from 'axe-core'
import { describe, expect, it, vi } from 'vitest'
import { render, screen, userEvent, waitFor } from '#render'
import { ActionMenu } from './action-menu'

const noViolations = async () => {
  const results = await axe.run(document.body, {
    rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
  })
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual([])
}

const show = (onSync = vi.fn(), onDisconnect = vi.fn()) => {
  render(
    <>
      <h1>Page</h1>
      <p>Outside</p>
      <ActionMenu
        label="Actions: ada@example.com"
        items={[
          { label: 'Settings', href: '/accounts?connection=a' },
          { label: 'Sync now', onClick: onSync },
          { label: 'Disconnect', destructive: true, onClick: onDisconnect },
        ]}
      />
    </>,
  )
  return { onSync, onDisconnect, trigger: screen.getByRole('button', { name: 'Actions: ada@example.com' }) }
}

describe('ActionMenu', () => {
  it('is a closed menu button until clicked: aria-haspopup, aria-expanded, and no menu in the page', () => {
    const { trigger } = show()
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('menuitem')).toBeNull()
  })

  it('a click opens a menu named by the button, with one menuitem per action, in order', async () => {
    const { trigger } = show()
    await userEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const menu = await screen.findByRole('menu')
    expect(menu.getAttribute('aria-labelledby')).toBe(trigger.id)
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Settings', 'Sync now', 'Disconnect'])
    await noViolations()
  })

  it('a link item is an <a> with its href; a destructive item is marked destructive and the others are not', async () => {
    const { trigger } = show()
    await userEvent.click(trigger)
    const settings = await screen.findByRole('menuitem', { name: 'Settings' })
    expect(settings.tagName).toBe('A')
    expect(settings.getAttribute('href')).toBe('/accounts?connection=a')
    expect(screen.getByRole('menuitem', { name: 'Disconnect' }).getAttribute('data-variant')).toBe('destructive')
    expect(screen.getByRole('menuitem', { name: 'Sync now' }).getAttribute('data-variant')).not.toBe('destructive')
  })

  it('a click on a button item runs its action once, closes the menu and returns focus to the button', async () => {
    const { trigger, onSync, onDisconnect } = show()
    await userEvent.click(trigger)
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Sync now' }))
    await waitFor(() => expect(onSync).toHaveBeenCalledTimes(1))
    expect(onDisconnect).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('keyboard: Enter opens with focus on the first item, arrows move (and wrap), Enter runs the focused item', async () => {
    const { trigger, onSync } = show()
    trigger.focus()
    await userEvent.keyboard('{Enter}')
    await screen.findByRole('menu')
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Settings'))
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement?.textContent).toBe('Sync now')
    await userEvent.keyboard('{ArrowDown}{ArrowDown}')
    expect(document.activeElement?.textContent).toBe('Settings')
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement?.textContent).toBe('Disconnect')
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement?.textContent).toBe('Sync now')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(onSync).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('ArrowDown on the button opens the menu too', async () => {
    const { trigger } = show()
    trigger.focus()
    await userEvent.keyboard('{ArrowDown}')
    await screen.findByRole('menu')
    await waitFor(() => expect(document.activeElement?.getAttribute('role')).toBe('menuitem'))
  })

  it('ArrowUp on the button opens it on the last item; Home and End jump to the first and last', async () => {
    const { trigger } = show()
    trigger.focus()
    await userEvent.keyboard('{ArrowUp}')
    await screen.findByRole('menu')
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Disconnect'))
    await userEvent.keyboard('{Home}')
    expect(document.activeElement?.textContent).toBe('Settings')
    await userEvent.keyboard('{End}')
    expect(document.activeElement?.textContent).toBe('Disconnect')
  })

  it('Tab closes it without running anything', async () => {
    const { trigger, onSync, onDisconnect } = show()
    await userEvent.click(trigger)
    await screen.findByRole('menu')
    await userEvent.tab()
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(onSync).not.toHaveBeenCalled()
    expect(onDisconnect).not.toHaveBeenCalled()
  })

  it('Escape closes it without running anything and returns focus to the button', async () => {
    const { trigger, onSync, onDisconnect } = show()
    await userEvent.click(trigger)
    await screen.findByRole('menu')
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    expect(onSync).not.toHaveBeenCalled()
    expect(onDisconnect).not.toHaveBeenCalled()
  })

  it('a click outside closes it without running anything', async () => {
    const { trigger, onSync, onDisconnect } = show()
    await userEvent.click(trigger)
    await screen.findByRole('menu')
    await userEvent.click(screen.getByText('Outside'))
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(onSync).not.toHaveBeenCalled()
    expect(onDisconnect).not.toHaveBeenCalled()
  })

  it('a second click on the button closes it', async () => {
    const { trigger } = show()
    await userEvent.click(trigger)
    await screen.findByRole('menu')
    await userEvent.click(trigger)
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  })
})
