import { copyTextToClipboard, el } from './helpers'
import { icons } from './icons'

type ContextEntry = {
  label: string
  shortcut?: string
  icon?: string
  disabled?: boolean
}
type ContextAction = ContextEntry & { run: () => void }
export type ContextCommand = ContextAction | (ContextEntry & { items: readonly (ContextAction | null)[] })
export type ContextItem = ContextCommand | null

const openMenus = new WeakMap<Document, (restore?: boolean) => void>()

export function closeContextMenu(document: Document, restore = false) {
  openMenus.get(document)?.(restore)
}

export function isContextMenuTarget(target: EventTarget | null) {
  return !!(target as Element | null)?.closest?.('.yy-context-menu')
}

function isContextMenuKey(event: KeyboardEvent) {
  return !event.isComposing && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
}

export function buttonCommand(label: string, button: HTMLButtonElement): ContextCommand {
  return {
    label, disabled: button.disabled,
    run: () => { if (button.isConnected && !button.closest('[hidden], [inert]')) button.click() },
  }
}

export function copyCommand(label: string, value: string, area: HTMLElement, notify?: (message: string) => void): ContextAction {
  return {
    label, icon: icons.copy,
    run: async () => {
      const copied = await copyTextToClipboard(value, area.ownerDocument)
      notify?.(copied ? '已复制' : '复制失败，请重试')
    },
  }
}

export function selectedText(area: HTMLElement) {
  const selection = area.ownerDocument.getSelection()
  return selection?.anchorNode && selection.focusNode && area.contains(selection.anchorNode) && area.contains(selection.focusNode)
    ? selection.toString() : ''
}

export function bindContextMenu(
  area: HTMLElement,
  label: string,
  commands: (target: Element, point?: { x: number; y: number }) => readonly ContextItem[],
  trigger: HTMLElement | ((target: Element) => HTMLElement) = area,
  keyboard?: { target: HTMLElement; selected: () => Element | null },
) {
  function open(event: Event, point?: { x: number; y: number }, target = event.target as Element | null) {
    if (event.defaultPrevented || !target?.closest || target.closest('input:not([type="checkbox"]), textarea, select, [inert], .yy-mobile')) return
    const items = commands(target, point)
    if (!items.some(Boolean)) return
    event.preventDefault()
    event.stopPropagation()
    const document = area.ownerDocument
    const window = document.defaultView!
    closeContextMenu(document)

    // 菜单跟随原生子窗口或弹窗，在视口内定位，避免被列表的滚动区裁掉。
    const host = area.closest('dialog[open], .app-dialog, .yy-modal') ?? area.closest('.yy-shell') ?? document.body
    const menu = el('div', { className: 'yy-context-menu yy-chrome', attrs: { role: 'menu', 'aria-label': label, tabindex: '-1' } })
    const submenu = el('div', {
      className: 'yy-context-menu yy-context-submenu yy-chrome',
      attrs: { role: 'menu', id: 'yy-context-submenu', tabindex: '-1', hidden: '' },
    })
    const events = new AbortController()
    const { signal } = events
    const observer = new MutationObserver(() => {
      if (!area.isConnected || area.closest('[hidden], [inert]')) close()
    })
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'inert'] })
    const anchor = typeof trigger === 'function' ? trigger(target) : trigger
    const rect = (point ? anchor : target).getBoundingClientRect()
    const active = document.activeElement as HTMLElement | null
    let branch: HTMLButtonElement | undefined
    let closeTimer = 0
    const edge = 8
    const buttons = (panel: HTMLElement) => [...panel.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]

    function close(restore = false) {
      if (signal.aborted) return
      events.abort()
      observer.disconnect()
      window.clearTimeout(closeTimer)
      openMenus.delete(document)
      menu.remove()
      submenu.remove()
      if (anchor.getAttribute('aria-haspopup') === 'menu') anchor.removeAttribute('aria-expanded')
      if (!restore) return
      const to = !point && active && (area.contains(active) || keyboard?.target === active) ? active
        : anchor.matches('button:not(:disabled), summary, [tabindex], [contenteditable="true"]') ? anchor : active
      if (to?.isConnected) to.focus({ preventScroll: true })
    }

    function closeBranch(restore = submenu.contains(document.activeElement)) {
      window.clearTimeout(closeTimer)
      if (!branch) return
      const parent = branch
      branch = undefined
      parent.setAttribute('aria-expanded', 'false')
      submenu.hidden = true
      if (restore) parent.focus({ preventScroll: true })
    }

    function deferBranchClose() {
      if (!branch) return
      window.clearTimeout(closeTimer)
      // 指针斜着移到子菜单时会经过相邻菜单项，留出穿过这段距离的时间。
      closeTimer = window.setTimeout(() => closeBranch(), 180)
    }

    function positionBranch() {
      if (!branch) return
      const parent = menu.getBoundingClientRect()
      const item = branch.getBoundingClientRect()
      if (item.bottom <= parent.top || item.top >= parent.bottom) { closeBranch(); return }
      const right = window.innerWidth - edge - parent.right + 1
      const left = parent.left - edge + 1
      submenu.style.maxWidth = ''
      const preferRight = submenu.offsetWidth <= right || right >= left
      submenu.style.maxWidth = `${Math.max(144, preferRight ? right : left)}px`
      const x = preferRight ? parent.right - 1 : parent.left - submenu.offsetWidth + 1
      submenu.style.left = `${Math.max(edge, Math.min(x, window.innerWidth - submenu.offsetWidth - edge))}px`
      submenu.style.top = `${Math.max(edge, Math.min(item.top - 5, window.innerHeight - submenu.offsetHeight - edge))}px`
    }

    function openBranch(item: HTMLButtonElement, command: Extract<ContextCommand, { items: unknown }>, focus: boolean) {
      window.clearTimeout(closeTimer)
      if (branch !== item) {
        closeBranch()
        branch = item
        item.setAttribute('aria-expanded', 'true')
        submenu.setAttribute('aria-label', command.label)
        render(submenu, command.items)
        submenu.hidden = false
        submenu.scrollTop = 0
        positionBranch()
      }
      if (focus) (buttons(submenu)[0] ?? submenu).focus({ preventScroll: true })
    }

    function render(panel: HTMLElement, entries: readonly ContextItem[]) {
      panel.replaceChildren(...entries.map(command => {
        if (!command) return el('div', { className: 'yy-menu-sep', attrs: { role: 'separator' } })
        const item = el('button', {
          className: 'yy-menu-item', type: 'button', attrs: { role: 'menuitem', tabindex: '-1' },
        }, el('span', { className: 'yy-menu-label', text: command.label }))
        if (command.icon) item.prepend(el('span', { className: 'yy-menu-check', html: command.icon }))
        if (command.shortcut) item.append(el('kbd', { className: 'yy-menu-kbd', text: command.shortcut }))
        if ('items' in command) {
          item.setAttribute('aria-haspopup', 'menu')
          item.setAttribute('aria-expanded', 'false')
          item.setAttribute('aria-controls', submenu.id)
          item.append(el('span', { className: 'yy-icon', html: icons.chevronRight }))
          item.addEventListener('pointerenter', event => {
            if (!item.disabled && event.pointerType !== 'touch') openBranch(item, command, false)
          })
          item.addEventListener('click', () => openBranch(item, command, true))
        } else {
          if (panel === menu) item.addEventListener('pointerenter', deferBranchClose)
          item.addEventListener('click', () => {
            close(true)
            command.run()
          })
        }
        item.disabled = !!command.disabled
        return item
      }))
    }

    openMenus.set(document, close)
    // 两个菜单独立滚动，子菜单不会被一级菜单的边框裁切。
    host.append(menu, submenu)
    if (anchor.getAttribute('aria-haspopup') === 'menu') anchor.setAttribute('aria-expanded', 'true')
    function outside(event: Event) {
      if (!menu.contains(event.target as Node) && !submenu.contains(event.target as Node)) close()
    }
    document.addEventListener('pointerdown', outside, { capture: true, signal })
    document.addEventListener('focusin', outside, { signal })
    document.addEventListener('scroll', event => {
      if ((event.target as Node | null)?.contains?.(area)) close(true)
    }, { capture: true, signal })
    window.addEventListener('resize', () => close(true), { signal })
    window.addEventListener('blur', () => close(), { signal })
    menu.addEventListener('scroll', positionBranch)
    for (const panel of [menu, submenu]) {
      panel.addEventListener('pointerenter', () => window.clearTimeout(closeTimer))
      panel.addEventListener('pointerleave', () => {
        if (!submenu.contains(document.activeElement)) deferBranchClose()
      })
      panel.addEventListener('contextmenu', event => { event.preventDefault(); event.stopPropagation() })
      panel.addEventListener('keydown', event => {
        const focusable = buttons(panel)
        const index = focusable.indexOf(document.activeElement as HTMLButtonElement)
        let next = -1
        switch (event.key) {
          case 'Tab': close(true); return
          case 'Escape': branch ? closeBranch(true) : close(true); break
          case 'ArrowLeft': if (branch) closeBranch(true); break
          case 'ArrowRight':
            if (focusable[index]?.getAttribute('aria-haspopup') === 'menu') focusable[index].click()
            break
          case 'Home': next = 0; break
          case 'End': next = focusable.length - 1; break
          case 'ArrowDown': next = (index + 1) % focusable.length; break
          case 'ArrowUp': next = index <= 0 ? focusable.length - 1 : index - 1; break
          default: return
        }
        event.preventDefault()
        event.stopPropagation()
        focusable[next]?.focus()
      })
    }
    render(menu, items)
    menu.style.left = `${Math.max(edge, Math.min(point?.x ?? rect.left, window.innerWidth - menu.offsetWidth - edge))}px`
    menu.style.top = `${Math.max(edge, Math.min(point?.y ?? rect.bottom, window.innerHeight - menu.offsetHeight - edge))}px`
    const first = buttons(menu)[0] ?? menu
    first.focus({ preventScroll: true })
  }

  area.addEventListener('contextmenu', event => open(event, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined))
  area.addEventListener('keydown', event => { if (isContextMenuKey(event)) open(event) })
  keyboard?.target.addEventListener('keydown', event => {
    if (isContextMenuKey(event)) open(event, undefined, keyboard.selected())
  })
  return (event: MouseEvent, target: Element) => open(event, undefined, target)
}
