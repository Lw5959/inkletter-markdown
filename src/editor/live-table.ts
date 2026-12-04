import { defaultKeymap, redo, undo } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { Annotation, EditorState, StateEffect, type Extension } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import type { EditorOptions } from '../contracts'
import { LiveBlock } from './live-block'
import { renderMarkdown } from './render'
import { markdownSyntax } from './syntax'
import { cellRanges, type TableCell } from './table'

export const cellEdit = Annotation.define<boolean>()
export const refreshTable = StateEffect.define<null>()

type MountedTable = { length: number; generation: number; close?: (refresh?: boolean) => void }
const mounts = new WeakMap<HTMLElement, MountedTable>()
const editing = new WeakMap<EditorView, HTMLElement>()
const pendingFocus = new WeakMap<EditorView, { doc: EditorState['doc']; from: number; row: number; column: number }>()

export function editingTable(view: EditorView) {
  const element = editing.get(view)
  if (!element?.isConnected) return null
  const from = view.posAtDOM(element)
  return { from, to: from + mounts.get(element)!.length }
}

export function tableTarget(view: EditorView, target: Element): (TableCell & { from: number; to: number }) | null {
  const cell = target.closest<HTMLTableCellElement>('td, th')
  const element = cell?.closest<HTMLElement>('.live-table-preview')
  if (!cell || !element || !view.dom.contains(element) || !mounts.has(element)) return null
  const table = element.querySelector('table')
  if (!table || cell.closest('table') !== table) return null
  const from = view.posAtDOM(element)
  const { doc } = view.state
  const last = doc.lineAt(from).number + table.rows.length
  if (last > doc.lines) return null
  return {
    from, to: doc.line(last).to,
    row: (cell.parentElement as HTMLTableRowElement).rowIndex, column: cell.cellIndex,
    rows: table.rows.length, columns: table.rows[0].cells.length,
  }
}

export function closeTableEdit(view: EditorView) {
  const element = editing.get(view)
  if (element) mounts.get(element)?.close?.(false)
}

export function focusTableCell(view: EditorView, from: number, row: number, column: number) {
  pendingFocus.set(view, { doc: view.state.doc, from, row, column })
}

function cellText(text: string) {
  // 新输入的竖线使用奇数个反斜杠，语法树和渲染器都会把它留在格内。
  return text.replace(/\r\n|[\r\n]/g, ' ').replace(/(\\*)\|/g, (_match, slashes: string) =>
    slashes.length % 2 === 1 ? slashes + '|' : slashes + '\\|')
}

export class LiveTable extends LiveBlock {
  constructor(readonly source: string, readonly options: EditorOptions, readonly readOnly: boolean, readonly inline: Extension) { super() }
  eq(other: LiveTable) { return other.source === this.source && other.readOnly === this.readOnly }

  toDOM(view: EditorView) {
    const element = view.dom.ownerDocument.createElement('div')
    element.className = 'live-block-preview live-table-preview'
    element.contentEditable = 'false'
    this.reserveHeight(element)
    mounts.set(element, { generation: 0, length: this.source.length })
    const start = (event: MouseEvent | KeyboardEvent) => {
      const cell = (event.target as HTMLElement | null)?.closest?.<HTMLTableCellElement>('td, th')
      if (view.state.readOnly) return
      if (!cell) {
        if (event.target instanceof Element && event.target.closest('.live-table-actions')) return
        const table = element.querySelector('table')
        if (!(event instanceof MouseEvent) || !table || event.clientY < table.getBoundingClientRect().bottom) return
        const { doc } = view.state
        const last = doc.lineAt(view.posAtDOM(element) + mounts.get(element)!.length)
        if (last.number >= doc.lines) return
        const next = doc.line(last.number + 1)
        if (next.text.trim()) return
        // 表格下边距属于不可编辑组件。点击这里时显式进入下一空行，避免光标仍指向原单元格。
        event.preventDefault()
        event.stopPropagation()
        closeTableEdit(view)
        view.dispatch({ selection: { anchor: next.from } })
        view.focus()
        return
      }
      if (!element.contains(cell) || cell.querySelector('.live-cell-editor')) return
      if (event.type === 'keydown') {
        const key = event as KeyboardEvent
        if (key.key !== 'Enter' || key.isComposing || key.keyCode === 229 || key.metaKey || key.ctrlKey || key.altKey || key.shiftKey) return
      }
      if (event.target instanceof Element && event.target.closest('a[href]') && (event.metaKey || event.ctrlKey)) return
      event.preventDefault()
      event.stopPropagation()
      const previous = editing.get(view)
      if (previous) mounts.get(previous)?.close?.()
      this.openCell(view, element, cell, event.type === 'click' ? event as MouseEvent : undefined)
    }
    element.addEventListener('mousedown', event => {
      if (event.button !== 0 || editing.get(view) !== element || !(event.target instanceof Element)) return
      const target = event.target
      // WebKit 会在 click 前触发失焦。切换单元格时让 click 先接住目标格，避免它被重绘替换。
      // 单元格里的链接和图片预览也要等到 click，再展开原文或打开目标。
      if (target.closest('.live-inline-preview') ||
          (target.closest('td, th, .live-table-actions') && !target.closest('.live-cell-editor'))) event.preventDefault()
    })
    element.addEventListener('click', start)
    // 候选字确认由系统输入法处理，不能触发内层编辑器的回车、跳格或行操作。
    element.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) event.stopPropagation()
    }, true)
    element.addEventListener('keydown', start)
    this.render(element, view)
    return element
  }

  updateDOM(dom: HTMLElement, view: EditorView, previous: LiveTable) {
    // 数据刚写回时保留正在编辑的单元格，避免输入法失焦。
    const mount = mounts.get(dom)
    if (!mount || previous.readOnly !== this.readOnly) return false
    if (!mount.close) this.render(dom, view)
    return true
  }

  private render(element: HTMLElement, view: EditorView) {
    const mount = mounts.get(element)!
    const generation = ++mount.generation
    mount.length = this.source.length
    renderMarkdown(this.source, this.options).then(html => {
      if (!element.isConnected || mount.generation !== generation || mount.close) return
      element.innerHTML = html
      const table = element.querySelector('table')
      if (table && element.closest('.yy-shell:not(.yy-mobile)')) {
        const frame = element.ownerDocument.createElement('div')
        frame.className = 'live-table-frame'
        const actions = element.ownerDocument.createElement('button')
        actions.type = 'button'
        actions.className = 'live-table-actions'
        actions.setAttribute('aria-label', '选中整张表格并打开操作')
        actions.setAttribute('aria-haspopup', 'menu')
        actions.textContent = '⋯'
        table.replaceWith(frame)
        frame.append(table, actions)
      }
      if (!view.state.readOnly) {
        for (const cell of element.querySelectorAll<HTMLTableCellElement>('td, th')) cell.tabIndex = 0
        const request = pendingFocus.get(view)
        if (request && request.doc === view.state.doc && request.from === view.posAtDOM(element)) {
          pendingFocus.delete(view)
          // 行列变动会重建预览。若用户已离开编辑器，异步渲染不能抢回焦点。
          const cell = table?.rows[request.row]?.cells[request.column]
          if (view.hasFocus && cell) this.openCell(view, element, cell)
        }
      }
      this.measureHeight(view, element)
    }).catch(() => {
      if (!element.isConnected || mount.generation !== generation || mount.close) return
      if (!element.firstChild) element.textContent = '表格暂时无法渲染'
      this.measureHeight(view, element)
    })
  }

  private openCell(view: EditorView, element: HTMLElement, cell: HTMLTableCellElement, click?: MouseEvent) {
    const tableFrom = view.posAtDOM(element)
    const { doc } = view.state
    const row = (cell.parentElement as HTMLTableRowElement).rowIndex
    const number = doc.lineAt(tableFrom).number + (row ? row + 1 : 0)
    if (number > doc.lines) return
    const line = doc.line(number)
    const cells = cellRanges(line.text)
    const end = line.text.trimEnd()
    const at = end.length
    const trailing = /(?<!\\)\|$/.test(end)
    const range = cells[cell.cellIndex] ?? { from: at, to: at }
    let from = line.from - tableFrom + range.from
    let to = line.from - tableFrom + range.to
    const mount = mounts.get(element)!
    if (from < 0 || to > mount.length) return
    let prefix = cells[cell.cellIndex] ? '' : (trailing ? ' ' : ' | ') + ' | '.repeat(cell.cellIndex - cells.length)
    let suffix = prefix ? ' |' : ''
    let current = line.text.slice(range.from, range.to)
    const preview = Array.from(cell.childNodes)
    const host = cell.ownerDocument.createElement('div')
    host.className = 'live-cell-editor'
    cell.replaceChildren(host)
    editing.set(view, element)

    const close = (refresh = true) => {
      if (mount.close !== close) return
      mount.close = undefined
      editing.delete(view)
      editor.destroy()
      cell.replaceChildren(...preview)
      if (refresh && element.isConnected) view.dispatch({ effects: refreshTable.of(null) })
    }
    mount.close = close
    const finish = () => { close(); view.focus(); return true }
    const moveCell = (delta: number) => {
      const cells = Array.from(element.querySelectorAll<HTMLTableCellElement>('th, td'))
      const next = cells[cells.indexOf(cell) + delta]
      if (!next) return finish()
      close(false)
      cell.textContent = current
      this.openCell(view, element, next)
      return true
    }
    const editor = new EditorView({ parent: host, state: EditorState.create({ doc: current, selection: { anchor: current.length }, extensions: [
      markdown({ extensions: markdownSyntax }),
      this.inline,
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-label': '编辑单元格' }),
      keymap.of([
        { key: 'Enter', run: finish },
        { key: 'Escape', run: finish },
        { key: 'Tab', run: () => moveCell(1) },
        { key: 'Shift-Tab', run: () => moveCell(-1) },
        { key: 'Mod-z', run: () => { finish(); return undo(view) } },
        { key: 'Mod-Shift-z', run: () => { finish(); return redo(view) } },
        { key: 'Mod-y', run: () => { finish(); return redo(view) } },
        ...defaultKeymap,
      ]),
      EditorView.updateListener.of(update => {
        if (!mount.close || !element.isConnected || (!update.docChanged && !update.selectionSet)) return
        const start = view.posAtDOM(element)
        const before = start + from
        const after = start + to
        if (view.state.readOnly || view.state.doc.sliceString(before, after) !== current) return
        const raw = update.state.doc.toString()
        const next = update.docChanged ? cellText(raw) : current
        const { anchor, head } = update.state.selection.main
        const offset = (position: number) => raw === next ? position : cellText(raw.slice(0, position)).length
        if (next === current) {
          view.dispatch({ selection: { anchor: before + offset(anchor), head: before + offset(head) } })
          return
        }
        const at = before + prefix.length
        const insert = prefix + next + suffix
        from += prefix.length
        to = from + next.length
        mount.length += insert.length - (after - before)
        current = next
        prefix = suffix = ''
        view.dispatch({
          changes: { from: before, to: after, insert },
          selection: { anchor: at + offset(anchor), head: at + offset(head) },
          userEvent: 'input.type', annotations: cellEdit.of(true),
        })
      }),
    ] }) })
    host.addEventListener('focusout', () => {
      // 切换单元格时保留其余表格 DOM，等点击落到目标格再重算预览。
      queueMicrotask(() => { if (!host.contains(cell.ownerDocument.activeElement)) close() })
    })
    if (click) {
      const position = editor.posAtCoords({ x: click.clientX, y: click.clientY }, false)
      if (position != null) editor.dispatch({ selection: { anchor: position } })
    } else editor.dispatch({ selection: { anchor: current.length } })
    editor.focus()
  }

  destroy(element: HTMLElement) {
    // 销毁前先让关闭例程跳过刷新，避免在父视图更新中再次 dispatch。
    mounts.get(element)?.close?.(false)
    mounts.delete(element)
  }

  ignoreEvent(event: Event) {
    const link = (event.target as HTMLElement | null)?.closest?.('a[href]')
    if (event.type !== 'click' || !link) return true
    const click = event as MouseEvent
    return !(this.readOnly || click.ctrlKey || click.metaKey || link.closest('.live-link-action-preview') ||
      (click.detail === 0 && link.closest('.live-cell-editor')))
  }
}
