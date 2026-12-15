import { Compartment, EditorState, Prec, StateEffect, StateField, Transaction } from '@codemirror/state'
import { EditorView, highlightActiveLine, keymap } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, invertedEffects, isolateHistory, redo, redoDepth, undo, undoDepth } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { defaultHighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { parser } from '@lezer/markdown'
import { markdownSyntax } from './syntax'
import type { Editor, EditorContext, EditorMode, EditorOptions, OutlineEntry, Presentation, Selection, TableContext, TableOperation } from '../contracts'
import { coalesceEndings, encode, encodedOffset, locate, originalOffset, originalSlice, rawBuffer, rawHistory, restoreRaw } from './buffer'
import { exportHistory, restoreHistory } from './transfer'
import { applyFormat, blockFormats, lineFormats } from './formats'
import { liveDecoration, liveInsertionPoint } from './live'
import { closeTableEdit, editingTable, focusTableCell, tableTarget } from './live-table'
import { canEditTable, editTable } from './table'
import { headingId, headingText, safeUrl } from './render'
import { frontMatter } from './front-matter'
import './document.css'
import './editor.css'

export { renderMarkdown, warmRenderer } from './render'

const outlineParser = parser.configure(markdownSyntax)
const presentationDefaults = { focus: false, typewriter: false, spellcheck: false }
const selectionEffect = StateEffect.define<Selection | null>()
const originalSelection = StateField.define<Selection | null>({
  create: () => null,
  update(value, tr) {
    let next = tr.selection || tr.docChanged ? null : value
    for (const effect of tr.effects) if (effect.is(selectionEffect)) next = effect.value
    return next
  },
})
const clipboardType = 'application/x-inkletter-markdown'

export function createEditor(host: HTMLElement, options: EditorOptions): Editor {
  host.id = 'write'
  const mode = new Compartment()
  const presentation = new Compartment()
  let currentMode: EditorMode = 'live'
  let display: Presentation = presentationDefaults
  let outlineCache: { doc: EditorState['doc']; raw: EditorState['doc']; entries: OutlineEntry[] } | undefined
  let typewriterFrame = 0
  const window = host.ownerDocument.defaultView!
  const live = liveDecoration(options, getOutline, from => {
    select({ anchor: from, head: from })
    view.focus()
  })
  const displayExtensions = () => [
    EditorState.readOnly.of(!!display.readonly),
    EditorView.editable.of(!display.readonly),
    display.focus ? highlightActiveLine() : [],
    EditorView.contentAttributes.of({
      spellcheck: String(display.spellcheck),
      ...(display.readonly ? { tabindex: '0', 'aria-readonly': 'true' } : {}),
    }),
  ]
  const modeExtensions = () => currentMode === 'live' ? live.extensions : syntaxHighlighting(defaultHighlightStyle)
  const extensions = () => [
    rawBuffer, originalSelection, rawHistory, coalesceEndings, history(),
    invertedEffects.of(tr => tr.docChanged || tr.effects.some(effect => effect.is(restoreRaw))
      ? [selectionEffect.of(tr.startState.field(originalSelection))] : []),
    keymap.of([...defaultKeymap, ...historyKeymap]),
    markdown({ extensions: markdownSyntax, codeLanguages: languages }),
    EditorView.lineWrapping,
    mode.of(modeExtensions()),
    presentation.of(displayExtensions()),
    EditorView.contentAttributes.of({ 'aria-label': 'Markdown 文档' }),
    EditorView.updateListener.of(update => {
      if (update.docChanged || update.startState.field(rawBuffer) !== update.state.field(rawBuffer)) options.onChange()
      if (update.selectionSet || update.docChanged) {
        updateFocusLine()
        options.onSelectionChange()
        if (display.typewriter && !update.view.composing && update.view.hasFocus) centerCaret()
      }
    }),
    Prec.high(EditorView.domEventHandlers({
      copy: (event, editor) => copy(event, editor, false),
      cut: (event, editor) => copy(event, editor, true),
      paste(event, editor) {
        if (editor.state.readOnly) return true
        const data = event.clipboardData
        if (!data) return false
        const files = Array.from(data.files)
        if (files.length && options.onAssetPaste) {
          event.preventDefault()
          void pasteAssets(files)
          return true
        }
        const value = data.getData(clipboardType) || data.getData('text/plain')
        if (!value) return false
        const { anchor, head } = getSelection()
        event.preventDefault()
        pasteText(Math.min(anchor, head), Math.max(anchor, head), value)
        return true
      },
      click(event) {
        if (!(event.target instanceof window.Element)) return false
        const anchor = event.target.closest<HTMLAnchorElement>('a[href]')
        const url = linkUrl(event.target)
        if (!url || (!anchor && !display.readonly && !event.metaKey && !event.ctrlKey)) return false
        event.preventDefault()
        openLink(url)
        return true
      },
    })),
  ]
  const view = new EditorView({ parent: host, state: EditorState.create({ extensions: extensions() }) })
  host.dataset.mode = currentMode

  function linkUrl(target: Element) {
    const link = target.closest<HTMLElement>('a[href], [data-markdown-url]')
    const url = link?.getAttribute('href') ?? link?.dataset.markdownUrl
    return url && safeUrl(url) ? url : undefined
  }

  function openLink(url: string) {
    if (url.startsWith('#')) {
      // 文档内锚点使用原文偏移跳转，也适用于混合换行的大纲。
      const target = getOutline().find(entry => '#' + entry.id === url || '#' + encodeURIComponent(entry.id ?? '') === url)
      if (target) select({ anchor: target.from, head: target.from })
    } else options.onOpenLink?.(url)
  }

  function contextAt(target: Element, point?: { x: number; y: number }): EditorContext | null {
    // 表格行内编辑器在失焦时提交。让系统菜单在单元格内保持原来的选区。
    if (view.composing || target.closest('.live-cell-editor')) return null
    const { state } = view
    const raw = state.field(rawBuffer)
    const offset = (position: number) => originalOffset(state.doc, raw, position)
    const selection = state.selection.main
    const position = point ? view.posAtCoords(point, false) : selection.head
    const preview = target.closest<HTMLElement>('.live-media-preview')
    const diagram = target.closest<HTMLElement>('.live-diagram-preview[tabindex]')
    const htmlBlock = target.closest<HTMLElement>('.live-html-block-preview')
    const image = target.closest<HTMLImageElement>('img[src]') ?? target.closest('.live-image-preview')?.querySelector('img[src]')
    if (position != null && point && !preview && !diagram && !htmlBlock && !state.readOnly &&
      (selection.empty || position < selection.from || position > selection.to)) {
      select({ anchor: offset(position), head: offset(position) }, false)
    }
    const context: EditorContext = {
      readonly: state.readOnly, selected: !view.state.selection.main.empty || getSelection().anchor !== getSelection().head,
      canUndo: undoDepth(state) > 0, canRedo: redoDepth(state) > 0,
      selectAll: () => { select({ anchor: 0, head: offset(state.doc.length) }, false); view.focus() },
    }
    const url = linkUrl(target)
    if (url) context.link = { url, open: () => openLink(url) }
    if (image?.naturalWidth) context.image = { src: image.currentSrc || image.src, name: image.alt || '图片' }
    if (diagram && !state.readOnly) context.editDiagram = () => diagram.click()
    if (!state.readOnly) {
      // 收起的组件位于语法起点，编辑时的预览或打开入口位于源码末尾。
      const tree = syntaxTree(state)
      const at = preview ? view.posAtDOM(preview) : position
      if (at != null) {
        let node = tree.resolveInner(at, preview && !preview.classList.contains('live-media-replacement') ? -1 : 1)
        const media = () => /^(?:Image|Link|Autolink)$/.test(node.name) ||
          (node.name === 'URL' && !/^(?:Image|Link|Autolink|LinkReference)$/.test(node.parent?.name ?? ''))
        while (node.parent && !media()) node = node.parent
        if (media()) {
          const { from, to } = node
          const destination = node.name === 'URL' ? node : node.getChild('URL')
          if (!context.link && node.name !== 'Image' && destination) {
            const address = state.doc.sliceString(destination.from, destination.to).replace(/^<|>$/g, '')
            const url = node.name === 'Autolink' && /^[^:@]+@/.test(address) ? 'mailto:' + address : address
            if (safeUrl(url)) context.link = { url, open: () => openLink(url) }
          }
          context.media = { image: !!image || node.name === 'Image', select: () => {
            select({ anchor: offset(from), head: offset(to) }); view.focus()
          } }
        }
      }
    }
    return context
  }

  function tableAt(target: Element): TableContext | null {
    const cell = tableTarget(view, target)
    if (!cell) return null
    const { state } = view
    const raw = state.field(rawBuffer)
    const from = originalOffset(state.doc, raw, cell.from)
    const to = originalOffset(state.doc, raw, cell.to)
    const source = originalSlice(state.doc, raw, cell.from, cell.to)
    // 右键菜单打开后单元格可能失焦并重绘。用原始文档快照校验菜单指向的表格。
    const canRun = (operation: TableOperation) => currentMode === 'live' && !view.state.readOnly &&
      view.state.doc === state.doc && view.state.field(rawBuffer) === raw && canEditTable(operation, cell)
    return {
      markdown: source, canRun, lastCell: cell.row === cell.rows - 1 && cell.column === cell.columns - 1,
      select() {
        closeTableEdit(view)
        select({ anchor: from, head: to }, false)
        view.focus()
      },
      run(operation, firstColumn) {
        if (!canRun(operation)) return false
        const next = editTable(source, operation, cell)
        if (next.text === source) return true
        closeTableEdit(view)
        replace(from, to, next.text, { anchor: from, head: from })
        if (next.text) focusTableCell(view, cell.from, next.row, firstColumn ? 0 : next.column)
        view.focus()
        return true
      },
    }
  }

  async function pasteAssets(files: File[]) {
    try {
      for (const file of files) await options.onAssetPaste?.(file)
    } catch (error) {
      // 协调层可以在回调中展示具体失败原因。
      console.error('粘贴附件失败', error)
    }
  }

  function copy(event: ClipboardEvent, editor: EditorView, cut: boolean) {
    const { anchor, head } = getSelection()
    if (anchor === head || !event.clipboardData) return false
    event.preventDefault()
    const from = Math.min(anchor, head)
    const to = Math.max(anchor, head)
    const value = rawSlice(from, to)
    event.clipboardData.setData('text/plain', value)
    event.clipboardData.setData(clipboardType, value)
    if (cut && !editor.state.readOnly) replace(from, to, '', { anchor: from, head: from }, 'delete.cut')
    return true
  }

  function rawSlice(from: number, to: number) {
    const { state } = view
    const raw = state.field(rawBuffer)
    const a = locate(state.doc, raw, from)
    const b = locate(state.doc, raw, to)
    return originalSlice(state.doc, raw, a.pos, b.pos + b.inside).slice(a.inside, b.inside ? -1 : undefined)
  }

  function pasteText(from: number, to: number, value: string) {
    const { state } = view
    if (!value || state.readOnly) return
    if (currentMode === 'live' && from === to) {
      const raw = state.field(rawBuffer)
      const pos = locate(state.doc, raw, from).pos
      const point = liveInsertionPoint(view, pos)
      if (point !== pos) {
        from = originalOffset(state.doc, raw, point)
        to = from
      }
    }
    const cursor = from + value.length
    replace(from, to, value, { anchor: cursor, head: cursor }, 'input.paste')
  }

  function getSelection(): Selection {
    const { state } = view
    const explicit = state.field(originalSelection)
    if (explicit) return explicit
    const raw = state.field(rawBuffer)
    const { anchor, head } = state.selection.main
    return { anchor: originalOffset(state.doc, raw, anchor), head: originalOffset(state.doc, raw, head) }
  }

  function select({ anchor, head }: Selection, scroll = true) {
    if (scroll) window.cancelAnimationFrame(scrollFrame)
    const { state } = view
    const raw = state.field(rawBuffer)
    const size = originalOffset(state.doc, raw, state.doc.length)
    anchor = Math.max(0, Math.min(size, anchor))
    head = Math.max(0, Math.min(size, head))
    view.dispatch({
      selection: { anchor: locate(state.doc, raw, anchor).pos, head: locate(state.doc, raw, head).pos },
      effects: selectionEffect.of({ anchor, head }),
      scrollIntoView: scroll,
    })
  }

  function replace(from: number, to: number, value: string, selection?: Selection, userEvent = 'input') {
    const { state } = view
    if (state.readOnly) return
    const raw = state.field(rawBuffer)
    const length = originalOffset(state.doc, raw, state.doc.length)
    if (from < 0 || to < from || to > length) throw new RangeError('替换范围超出 Markdown 文档')
    if (from === to && !value) return
    const a = locate(state.doc, raw, from)
    const b = locate(state.doc, raw, to)
    // 邻接的 CR 和 LF 可合并为一个逻辑换行。只检查替换两侧紧邻的换行。
    const first = state.doc.lineAt(a.pos)
    const last = state.doc.lineAt(b.pos)
    const start = a.pos === first.from && first.number > 1 ? a.pos - 1 : a.pos
    const end = b.pos === last.to && last.number < state.doc.lines ? b.pos + 1 : b.pos
    const rawStart = originalOffset(state.doc, raw, start)
    const rawEnd = originalOffset(state.doc, raw, end)
    const changed = encode(rawSlice(rawStart, from) + value + rawSlice(to, rawEnd))
    const previous = getSelection()
    const map = (position: number) => position <= from ? position : position >= to
      ? position + value.length - (to - from) : from + value.length
    const next = selection ?? { anchor: map(previous.anchor), head: map(previous.head) }
    const changes = state.changes({ from: start, to: end, insert: changed.doc })
    const nextDoc = changes.apply(state.doc)
    const nextRaw = raw.replace(encodedOffset(state.doc, raw, start), encodedOffset(state.doc, raw, end), changed.raw)
    view.dispatch({
      changes,
      selection: { anchor: locate(nextDoc, nextRaw, next.anchor).pos, head: locate(nextDoc, nextRaw, next.head).pos },
      effects: [restoreRaw.of(nextRaw), selectionEffect.of(next)],
      annotations: [Transaction.userEvent.of(userEvent), isolateHistory.of('full')],
      scrollIntoView: !!selection,
    })
  }

  function getOutline() {
    const { doc } = view.state
    const raw = view.state.field(rawBuffer)
    if (outlineCache?.doc === doc && outlineCache.raw === raw) return outlineCache.entries
    const normalized = doc.toString()
    const yaml = frontMatter(normalized)
    const yamlLen = yaml?.[0].length ?? 0
    const body = yamlLen ? normalized.slice(yamlLen) : normalized
    const entries: OutlineEntry[] = []
    const used = new Set<string>()
    outlineParser.parse(body).iterate({
      enter(node) {
        const heading = /^(ATX|Setext)Heading([1-6])$/.exec(node.name)
        if (!heading) return
        const from = node.from + yamlLen
        const to = node.to + yamlLen
        const title = headingText(doc.sliceString(from, to)
          .replace(/^#{1,6}[ \t]*|[ \t]+#+[ \t]*$/g, '')
          .replace(/\n[ \t]*[=-]+[ \t]*$/, '').trim())
        entries.push({ level: Number(heading[2]), title, from: originalOffset(doc, raw, from), id: headingId(title, used) })
      },
    })
    outlineCache = { doc, raw, entries }
    return entries
  }

  function updateFocusLine() {
    host.classList.toggle('editor-focus', display.focus)
  }

  function centerCaret() {
    window.cancelAnimationFrame(typewriterFrame)
    typewriterFrame = window.requestAnimationFrame(() => {
      if (host.isConnected && display.typewriter && !view.composing) {
        view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: 'center' }) })
      }
    })
  }

  const scrollHost = host.closest<HTMLElement>('.yy-paper') ?? view.scrollDOM
  let scrollFrame = 0
  function restoreScroll(top: number) {
    window.cancelAnimationFrame(scrollFrame)
    scrollHost.scrollTop = top
    scrollFrame = window.requestAnimationFrame(() => { scrollHost.scrollTop = top })
  }

  return {
    setMarkdown(value, savedHistory) {
      window.cancelAnimationFrame(scrollFrame)
      if (savedHistory) {
        view.setState(restoreHistory(value, savedHistory, extensions()))
      } else {
        const { doc, raw } = encode(value)
        view.setState(EditorState.create({ doc, extensions: extensions().concat(rawBuffer.init(() => raw)) }))
      }
      scrollHost.scrollTop = 0
    },
    getMarkdown: () => originalSlice(view.state.doc, view.state.field(rawBuffer)),
    getSelection,
    selectedImage: () => currentMode === 'live' ? live.selectedImage(view) : undefined,
    getPosition: () => ({ ...getSelection(), scroll: scrollHost.scrollTop }),
    restorePosition(position) {
      select(position, false)
      restoreScroll(position.scroll)
    },
    captureBuffer() {
      const state = view.state
      const top = scrollHost.scrollTop
      return {
        restore() {
          view.setState(state)
          view.dispatch({ effects: [mode.reconfigure(modeExtensions()), presentation.reconfigure(displayExtensions())] })
          restoreScroll(top)
        },
        exportHistory: () => exportHistory(state),
      }
    },
    contextAt,
    tableAt,
    select,
    replace,
    pasteText,
    setMode(next) {
      if (currentMode === next) return
      currentMode = next
      host.dataset.mode = next
      view.dispatch({ effects: mode.reconfigure(modeExtensions()) })
    },
    setPresentation(value) {
      display = value
      view.dispatch({ effects: presentation.reconfigure(displayExtensions()) })
      updateFocusLine()
      if (display.typewriter) centerCaret()
    },
    format(kind) {
      if (view.state.readOnly) return
      // 表格中的块级命令会破坏分列，用户可在表格外继续插入段落结构。
      if (currentMode === 'live' && (blockFormats.has(kind) || lineFormats.has(kind) || kind === 'clear') &&
          (editingTable(view) || tableTarget(view, host.ownerDocument.activeElement ?? host))) return
      const { doc } = view.state
      const raw = view.state.field(rawBuffer)
      const { anchor, head } = getSelection()
      let from = Math.min(anchor, head)
      let to = Math.max(anchor, head)
      const first = doc.lineAt(locate(doc, raw, from).pos)
      const last = doc.lineAt(locate(doc, raw, to).pos)
      const eol = first.number < doc.lines ? originalSlice(doc, raw, first.to, first.to + 1)
        : first.number > 1 ? originalSlice(doc, raw, first.from - 1, first.from) : '\n'
      if (lineFormats.has(kind) || (kind === 'clear' && from === to)) {
        const ending = last.number > first.number && to === originalOffset(doc, raw, last.from)
          ? doc.line(last.number - 1) : last
        from = originalOffset(doc, raw, first.from)
        to = originalOffset(doc, raw, ending.to)
      }
      const formatted = applyFormat(kind, rawSlice(from, to), eol)
      const leading = blockFormats.has(kind) && from > 0 ? eol + eol : ''
      const trailing = blockFormats.has(kind) && to < originalOffset(doc, raw, doc.length) ? eol + eol : ''
      const start = from + leading.length + formatted.start
      const end = from + leading.length + formatted.end
      replace(from, to, leading + formatted.text + trailing, anchor <= head ? { anchor: start, head: end } : { anchor: end, head: start })
      if (kind === 'table' && currentMode === 'live') {
        const next = view.state
        focusTableCell(view, locate(next.doc, next.field(rawBuffer), from + leading.length).pos, 0, 0)
        // 插表命令立即刷新实时视图，让光标直接进入首格。
        live.refreshBlocks(view)
      }
      view.focus()
    },
    getOutline,
    focus: () => view.focus(),
    undo: () => { if (!view.state.readOnly) undo(view) },
    redo: () => { if (!view.state.readOnly) redo(view) },
    destroy: () => {
      window.cancelAnimationFrame(typewriterFrame)
      view.destroy()
    },
  }
}
