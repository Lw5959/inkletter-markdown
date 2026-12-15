import type { DocumentTabOperation, DocumentTabView, ShellActions } from '../contracts'
import { bindContextMenu, copyCommand } from './context-menu'
import { el } from './helpers'
import { icons } from './icons'

type DesktopActions = {
  dispatch: ShellActions['dispatch']
  notify: (message: string) => void
}

function bindDrag(button: HTMLButtonElement, strip: HTMLElement, detach: () => void) {
  let dragged = false
  button.addEventListener('click', event => {
    if (dragged && event.detail) event.stopImmediatePropagation()
  })
  button.addEventListener('pointerdown', start => {
    if (start.button !== 0 || !start.isPrimary || start.pointerType === 'touch') return
    dragged = false
    // 原生文件拖放由 Tauri 接管。标签用指针捕获，拖出窗口后仍能收到松手事件。
    button.setPointerCapture(start.pointerId)
    const events = new AbortController()
    const { signal } = events
    const hint = el('div', { className: 'yy-tab-drag-hint', text: '松开以移到新窗口' })
    const outside = (event: PointerEvent) => {
      const bounds = strip.getBoundingClientRect()
      return event.clientY < bounds.top - 8 || event.clientY > bounds.bottom + 8 ||
        event.clientX < bounds.left - 8 || event.clientX > bounds.right + 8
    }
    const cancel = () => {
      events.abort()
      hint.remove()
      button.classList.remove('is-dragging')
    }
    button.addEventListener('pointermove', event => {
      if (event.pointerId !== start.pointerId) return
      if (!dragged && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 6) return
      dragged = true
      button.classList.add('is-dragging')
      if (!outside(event)) { hint.remove(); return }
      if (!hint.isConnected) strip.append(hint)
      hint.style.left = `${Math.min(event.clientX + 12, window.innerWidth - hint.offsetWidth)}px`
      hint.style.top = `${Math.min(event.clientY + 12, window.innerHeight - hint.offsetHeight)}px`
    }, { signal })
    button.addEventListener('pointerup', event => {
      if (event.pointerId !== start.pointerId) return
      cancel()
      if (dragged && outside(event)) detach()
    }, { signal })
    button.addEventListener('lostpointercapture', cancel, { signal })
    button.addEventListener('pointercancel', cancel, { signal })
    window.addEventListener('blur', cancel, { signal })
    window.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); cancel() }
    }, { capture: true, signal })
  })
}

export function createDocumentTabs(select: (id: number) => void, close: (id: number) => void, desktop?: DesktopActions) {
  const element = el('div', { className: 'yy-document-tabs yy-chrome', attrs: { 'aria-label': '打开的文档', role: 'group', hidden: '' } })
  const rows = new Map<number, { row: HTMLElement; open: HTMLButtonElement; close: HTMLButtonElement; tab: DocumentTabView }>()
  if (desktop) bindContextMenu(element, '标签栏操作', () => [
    { label: '新建文档', icon: icons.filePlus, run: () => desktop.dispatch({ type: 'new' }) },
    { label: '打开文件…', icon: icons.folderOpen, run: () => desktop.dispatch({ type: 'open' }) },
    { label: '新建窗口', run: () => desktop.dispatch({ type: 'new-window' }) },
  ])
  function render(tabs: DocumentTabView[], active: number | undefined) {
    // 单文档用原有标题栏。打开第二份后再显示切换条，给窄屏留出正文空间。
    if (tabs.length < 2) tabs = []
    element.hidden = tabs.length === 0
    for (const [id, row] of rows) {
      if (!tabs.some(tab => tab.id === id)) { row.row.remove(); rows.delete(id) }
    }
    for (const tab of tabs) {
      let item = rows.get(tab.id)
      if (!item) {
        const open = el('button', { className: 'yy-document-tab-open', type: 'button', attrs: { 'data-tab-id': String(tab.id) } })
        const remove = el('button', { className: 'yy-document-tab-close', type: 'button', html: icons.close })
        const row = el('div', { className: 'yy-document-tab' }, open, remove)
        const id = tab.id
        if (desktop) {
          const run = (operation: DocumentTabOperation) => () => desktop.dispatch({ type: 'document-tab', operation, id })
          bindDrag(open, element, run('detach'))
          bindContextMenu(row, '标签页操作', () => {
            // 另存、重命名后行节点会复用，菜单按右击时的路径和保存状态生成。
            const { path, dirty } = rows.get(id)!.tab
            return [
              { label: '保存', icon: icons.save, disabled: !dirty && !!path, run: run('save') },
              { label: '移到新窗口', run: run('detach') },
              ...(path ? [copyCommand('复制文件路径', path, row, desktop.notify),
                { label: '在文件管理器中显示', icon: icons.folder, run: () => desktop.dispatch({ type: 'reveal-file', path }) }] : []), null,
              { label: '关闭标签页', icon: icons.close, run: run('close') },
              { label: '关闭其他标签页', run: run('close-others') },
            ]
          }, open)
        }
        open.addEventListener('click', () => select(id))
        remove.addEventListener('click', () => close(id))
        element.append(row)
        item = { row, open, close: remove, tab }
        rows.set(tab.id, item)
      }
      item.tab = tab
      const label = tab.title + (tab.dirty ? ' •' : '')
      if (item.open.textContent !== label) item.open.textContent = label
      item.open.title = tab.path ?? tab.title
      item.open.setAttribute('aria-pressed', String(tab.id === active))
      item.close.setAttribute('aria-label', `关闭 ${tab.title}`)
    }
  }
  return { element, render }
}
