// The ActionMenu composite (#916): a set of actions behind one button, the WAI-ARIA menu button pattern, hand-rolled (916.8: Radix
// `DropdownMenu` brought its popper and took the gallery's lists bundle past its 100 KB budget).
// The button carries `aria-haspopup="menu"` and `aria-expanded`, and its accessible name is `label` (it shows only an icon); the open
// `menu` is labelled by the button and holds one `menuitem` per action. Enter, Space or ArrowDown on the button opens it with focus on the
// first item (a click too); ArrowUp opens it on the last; arrow keys move between items and wrap, Home and End jump; Escape closes it and focus
// goes back to the button; Tab closes it and moves on from the button; a pointer press outside closes it.
// Non-modal: the page behind it is neither hidden from assistive technology nor made inert. Not portalled: the menu stays in the DOM right
// after its button, inside the page's landmarks (axe's `region` rule), positioned under the button's right edge.
// A button item runs its `onClick` after the menu has closed and focus is back on the button, so a dialog the action opens records the
// button as its opener and returns focus there. A link item is an `<a href>` that navigates as a link does. A destructive item is marked
// `data-variant="destructive"` and drawn in the destructive colour.
import { Ellipsis } from 'lucide-react'
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react'
import { cn } from '../lib/utils'
import { buttonVariants } from './ui/button'

export interface ActionMenuItem {
  label: string
  /** A button item: called once the menu has closed. */
  onClick?: () => void
  /** A link item: navigates here. Wins over `onClick`. */
  href?: string
  destructive?: boolean
}

export interface ActionMenuProps {
  /** The button's accessible name, and so the menu's. */
  label: string
  items: ActionMenuItem[]
}

const itemClass =
  'flex w-full cursor-default items-center rounded-sm px-2 py-1.5 text-left text-sm outline-none select-none hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground data-[variant=destructive]:text-destructive'

const menuItems = (menu: HTMLElement | null) => [...(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]

export function ActionMenu({ label, items }: ActionMenuProps) {
  const id = useId()
  const triggerId = `${id}-button`
  const menuId = `${id}-menu`
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  // `open` holds the index of the item to focus when the menu opens; null is closed.
  const [open, setOpen] = useState<number | null>(null)
  const isOpen = open !== null

  useEffect(() => {
    if (open === null) return
    const all = menuItems(menu.current)
    all[(open + all.length) % all.length]?.focus()
  }, [open])

  useEffect(() => {
    if (!isOpen) return
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(null)
    }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [isOpen])

  const close = () => {
    setOpen(null)
    trigger.current?.focus()
  }

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setOpen(0)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setOpen(-1)
    }
  }

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const all = menuItems(menu.current)
    const at = all.indexOf(document.activeElement as HTMLElement)
    const move = (to: number) => {
      event.preventDefault()
      all[(to + all.length) % all.length]?.focus()
    }
    switch (event.key) {
      case 'ArrowDown':
        return move(at + 1)
      case 'ArrowUp':
        return move(at - 1)
      case 'Home':
        return move(0)
      case 'End':
        return move(all.length - 1)
      case 'Escape':
        event.preventDefault()
        return close()
      case 'Tab':
        // Focus goes back to the button first, so the browser's Tab moves on from it.
        return close()
    }
  }

  return (
    <div ref={root} className="relative inline-block">
      <button
        ref={trigger}
        id={triggerId}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        {...(isOpen ? { 'aria-controls': menuId } : {})}
        className={cn(buttonVariants({ variant: 'secondary', size: 'sm' }), 'px-2')}
        onClick={() => setOpen(isOpen ? null : 0)}
        onKeyDown={onTriggerKeyDown}
      >
        <Ellipsis aria-hidden="true" className="size-4" />
      </button>
      {isOpen ? (
        <div
          ref={menu}
          id={menuId}
          role="menu"
          aria-labelledby={triggerId}
          aria-orientation="vertical"
          tabIndex={-1}
          className="absolute top-full right-0 z-50 mt-1 flex min-w-40 flex-col rounded-md border bg-background p-1 text-foreground shadow-md"
          onKeyDown={onMenuKeyDown}
        >
          {items.map((item) => {
            const variant = item.destructive ? 'destructive' : 'default'
            return item.href !== undefined ? (
              <a
                key={item.label}
                role="menuitem"
                tabIndex={-1}
                href={item.href}
                data-variant={variant}
                className={itemClass}
                onClick={() => setOpen(null)}
              >
                {item.label}
              </a>
            ) : (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                tabIndex={-1}
                data-variant={variant}
                className={itemClass}
                onClick={() => {
                  // Close and focus the button before the action, so a dialog it opens records the button as its opener.
                  close()
                  item.onClick?.()
                }}
              >
                {item.label}
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
