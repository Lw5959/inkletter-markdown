import type { DocumentTabView } from '../contracts'
import { el } from './helpers'
import { icons } from './icons'

export function createDocumentTabs(select: (id: number) => void, close: (id: number) => void) {
  const element = el('div', { className: 'yy-document-tabs yy-chrome', attrs: { 'aria-label': '打开的文档', role: 'group', hidden: '' } })
  const rows = new Map<number, { row: HTMLElement; open: HTMLButtonElement; close: HTMLButtonElement }>()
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
        const open = el('button', { className: 'yy-document-tab-open', type: 'button' })
        const remove = el('button', { className: 'yy-document-tab-close', type: 'button', html: icons.close })
        open.addEventListener('click', () => select(tab.id))
        remove.addEventListener('click', () => close(tab.id))
        const row = el('div', { className: 'yy-document-tab' }, open, remove)
        element.append(row)
        item = { row, open, close: remove }
        rows.set(tab.id, item)
      }
      const label = tab.title + (tab.dirty ? ' •' : '')
      if (item.open.textContent !== label) item.open.textContent = label
      item.open.title = tab.path ?? tab.title
      item.open.setAttribute('aria-pressed', String(tab.id === active))
      item.close.setAttribute('aria-label', `关闭 ${tab.title}`)
    }
  }
  return { element, render }
}
