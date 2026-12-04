import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view'
import type { ViewUpdate } from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import { RangeSet, StateEffect, StateField, Transaction } from '@codemirror/state'
import type { EditorSelection, EditorState, Extension, Line, Range } from '@codemirror/state'
import type { EditorOptions, OutlineEntry } from '../contracts'
import { renderMarkdown, safeUrl } from './render'
import { frontMatter } from './front-matter'
import { LiveBlock } from './live-block'
import { cellEdit, editingTable, LiveTable, refreshTable } from './live-table'
import { tablePreviewLimit } from './table'

const marks: Record<string, string> = {
  StrongEmphasis: 'strong', Emphasis: 'em', Strikethrough: 'del', InlineCode: 'code',
  Link: 'link', Autolink: 'link', LinkReference: 'reference', TableCell: 'cell',
}
const inlineTags: Record<string, string> = { Highlight: 'mark', Subscript: 'sub', Superscript: 'sup' }
const markTags: Record<string, string> = { StrongEmphasis: 'strong', Emphasis: 'em', Strikethrough: 'del', InlineCode: 'code' }
const markers = new Set(['EmphasisMark', 'StrikethroughMark', 'CodeMark', 'HeaderMark', 'LinkMark', 'HighlightMark', 'SubscriptMark', 'SuperscriptMark', 'QuoteMark'])
const blocks: Record<string, string> = {
  Blockquote: 'quote', Table: 'table', FencedCode: 'fence', CodeBlock: 'fence',
}
const previewLimits: Record<string, number> = {
  Table: tablePreviewLimit, FencedCode: 32_000, CodeBlock: 32_000, Blockquote: 32_000, HorizontalRule: 8192,
}
type PreviewKind = 'inline' | 'block' | 'metadata' | 'image' | 'link' | 'link-action' | 'diagram'
type MarkdownTree = ReturnType<typeof syntaxTree>
type MarkdownNode = MarkdownTree['topNode']
const mediaNodes = new Set(['Image', 'Link', 'Autolink'])
const diagramLanguages = new Set(['mermaid', 'flowchart', 'sequence'])
const diagramRenders = new WeakMap<HTMLElement, object>()
// 行内 $ 公式内侧不能紧邻空白，与 markdown-it-texmath 一致，避免误识别货币。
const inlinePreviewPattern = /(?:\$(?!\s)(?:[^$\n\\]|\\.)+?(?<!\s)\$|<u>.*?<\/u>|\\\(.+?\\\))/gi
const formulaDelimiter = /^\s*\$\$\s*$/

function fenceLanguage(node: MarkdownNode, doc: EditorState['doc']) {
  const info = node.getChild('CodeInfo')
  return info ? doc.sliceString(info.from, info.to).trim().split(/\s+/, 1)[0].toLowerCase() : ''
}

function isDiagramFence(node: MarkdownNode, doc: EditorState['doc']) {
  return node.name === 'FencedCode' && node.to - doc.lineAt(node.from).from <= previewLimits.FencedCode &&
    diagramLanguages.has(fenceLanguage(node, doc))
}

function formulaBlockEnd(first: Line, doc: EditorState['doc'], tree: MarkdownTree) {
  if (!formulaDelimiter.test(first.text)) return
  let inside = tree.resolveInner(first.from, 1)
  while (inside.parent) {
    if (/^(?:FencedCode|CodeBlock|Blockquote)$/.test(inside.name)) return
    inside = inside.parent
  }
  const tail = doc.sliceString(first.to, Math.min(first.to + 8192, doc.length))
  const match = /^\n[\s\S]+?^[ \t]*\$\$[ \t]*$/m.exec(tail)
  if (match?.index === 0) return doc.lineAt(first.to + match[0].length)
}

class Preview extends LiveBlock {
  constructor(readonly source: string, readonly options: EditorOptions, readonly kind: PreviewKind,
    readonly editOffset?: number, readonly definitions = '', readonly replacesMedia = false) { super() }
  eq(other: Preview) {
    return other.source === this.source && other.kind === this.kind && other.editOffset === this.editOffset &&
      other.definitions === this.definitions && other.replacesMedia === this.replacesMedia
  }

  private get media() { return this.kind === 'image' || this.kind === 'link' || this.kind === 'link-action' }
  private get inline() { return this.media || this.kind === 'inline' }

  toDOM(view: EditorView) {
    const inline = this.inline
    const element: HTMLElement = view.dom.ownerDocument.createElement(inline ? 'span' : 'div')
    element.className = inline ? 'live-inline-preview' : 'live-block-preview'
    if (this.kind === 'metadata') element.classList.add('live-metadata-preview')
    if (this.kind === 'diagram') element.classList.add('live-diagram-preview')
    if (this.media) {
      element.classList.add('live-media-preview', `live-${this.kind}-preview`)
    }
    if (this.replacesMedia) element.classList.add('live-media-replacement')
    element.contentEditable = 'false'
    if (!inline) this.reserveHeight(element)
    const offset = this.editOffset
    if (offset !== undefined) {
      if (!inline) {
        element.tabIndex = 0
        element.setAttribute('aria-label', this.kind === 'diagram' ? '编辑图表' : '编辑此 Markdown 块')
      }
      if (this.kind === 'diagram') {
        element.setAttribute('role', 'button')
        element.title = '点击编辑图表代码'
      }
      const edit = (event: MouseEvent | KeyboardEvent) => {
        if (view.state.readOnly) return
        const link = (event.target as HTMLElement)?.closest?.('a[href]')
        // 普通点击进入源码。组合键点击和键盘激活链接沿用打开目标的行为。
        if (link && (!inline || event.metaKey || event.ctrlKey || event.detail === 0)) return
        event.preventDefault()
        event.stopPropagation()
        const anchor = view.posAtDOM(element) + offset
        view.dispatch({ selection: { anchor }, scrollIntoView: this.kind === 'diagram' })
        view.focus()
      }
      element.addEventListener('click', edit)
      if (!inline) element.addEventListener('keydown', event => {
        if (event.key === 'Enter' || (this.kind === 'diagram' && event.key === ' ')) edit(event)
      })
    }
    this.render(element, view)
    return element
  }

  updateDOM(element: HTMLElement, view: EditorView, previous: Preview) {
    if (this.kind !== 'diagram' || previous.kind !== this.kind || previous.editOffset !== this.editOffset) return false
    // 保留当前图表的 DOM，直到新版本完成渲染。较早的渲染结果不能覆盖新输入。
    this.height = previous.height
    this.render(element, view)
    return true
  }

  private render(element: HTMLElement, view: EditorView) {
    const request = {}
    if (this.kind === 'diagram') diagramRenders.set(element, request)
    const active = () => element.isConnected && (this.kind !== 'diagram' || diagramRenders.get(element) === request)
    void renderMarkdown(this.source + this.definitions, this.kind === 'link-action' ? {} : this.options).then(html => {
      if (!active()) return
      if (this.kind === 'link-action') {
        // 源码展开时只补一个打开入口，触屏也能跳转。模板中的图片不会进入正文。
        const template = element.ownerDocument.createElement('template')
        template.innerHTML = html
        const link = template.content.querySelector<HTMLAnchorElement>('a[href]')
        if (link?.getAttribute('href')) {
          link.textContent = '↗'
          link.title = '打开链接'
          link.setAttribute('aria-label', '打开链接')
          element.replaceChildren(link)
          view.requestMeasure()
        }
        return
      }
      // 渲染器在段落后输出换行。行内预览去掉外侧空白，避免在相邻标点前多出空格。
      element.innerHTML = this.inline ? html.trim() : html
      if (this.kind === 'diagram' && this.editOffset !== undefined && !element.querySelector('.markdown-diagram > svg')) {
        element.textContent = '图表无法渲染，请检查代码。'
      }
      if (this.media) {
        for (const link of element.querySelectorAll<HTMLAnchorElement>('a[href]')) {
          const href = link.getAttribute('href')!
          if (href) link.dataset.markdownUrl = href
          else link.removeAttribute('href')
        }
        for (const image of element.querySelectorAll<HTMLImageElement>('img')) {
          const unavailable = () => {
            const note = element.ownerDocument.createElement('span')
            note.className = 'live-media-unavailable'
            note.textContent = '图片无法预览'
            image.replaceWith(note)
            view.requestMeasure()
          }
          const src = image.getAttribute('src')
          if (!src) unavailable()
          else {
            image.addEventListener('error', unavailable, { once: true })
            image.addEventListener('load', () => view.requestMeasure(), { once: true })
          }
        }
        // 空标题或解析失败时保留可见的编辑入口。
        if (this.replacesMedia && !element.textContent?.trim() && !element.querySelector('img')) element.textContent = this.source
        if (!this.replacesMedia && !element.querySelector('a[href], img, .live-media-unavailable')) element.replaceChildren()
      }
      if (this.inline) view.requestMeasure()
      else this.measureHeight(view, element)
    }).catch(() => {
      if (!active()) return
      if (this.kind === 'link-action') return
      element.textContent = this.replacesMedia ? this.source : '暂时无法渲染此内容'
      if (!this.inline) this.measureHeight(view, element)
    })
  }
  ignoreEvent(event: Event) { return event.type !== 'click' }
}

class LargePreview extends WidgetType {
  eq() { return true }

  toDOM(view: EditorView) {
    const element = view.dom.ownerDocument.createElement('div')
    element.className = 'live-block-preview live-large-preview'
    element.textContent = '此区块超过实时预览大小，可切换源码查看并编辑'
    return element
  }
}

class Bullet extends WidgetType {
  eq() { return true }
  toDOM(view: EditorView) {
    const bullet = view.dom.ownerDocument.createElement('span')
    bullet.className = 'live-bullet'
    bullet.setAttribute('aria-hidden', 'true')
    bullet.innerHTML = '<svg viewBox="0 0 10 12" width=".65em" height=".8em"><circle cx="5" cy="6" r="2.3" fill="currentColor"/></svg>'
    return bullet
  }
}

class TaskCheckbox extends WidgetType {
  constructor(readonly position: number, readonly checked: boolean, readonly readonly: boolean) { super() }
  eq(other: TaskCheckbox) {
    return this.position === other.position && this.checked === other.checked && this.readonly === other.readonly
  }
  toDOM(view: EditorView) {
    const input = view.dom.ownerDocument.createElement('input')
    input.type = 'checkbox'
    input.className = 'task-list-item-checkbox'
    // Typora 主题会用 [checked] 选择器绘制勾号，DOM 属性和状态需要同步。
    input.toggleAttribute('checked', this.checked)
    input.checked = this.checked
    input.disabled = this.readonly
    input.setAttribute('aria-label', '任务完成状态')
    input.addEventListener('change', () => {
      if (view.state.readOnly) return
      // 动态定位复选框位置，避免组合输入期间复用旧装饰导致写入偏移错位。
      const pos = input.isConnected ? view.posAtDOM(input) : this.position
      if (!/^\[[ xX]\]$/.test(view.state.doc.sliceString(pos, pos + 3))) return
      view.dispatch({
        changes: { from: pos + 1, to: pos + 2, insert: input.checked ? 'x' : ' ' },
        userEvent: 'input',
      })
    })
    return input
  }
}

const tocTimers = new WeakMap<HTMLElement, number>()

class Toc extends WidgetType {
  constructor(readonly outline: () => OutlineEntry[], readonly jump: (from: number) => void, readonly version: object) { super() }
  eq(other: Toc) { return other.version === this.version }
  toDOM(view: EditorView) {
    const element = view.dom.ownerDocument.createElement('nav')
    element.className = 'live-block-preview live-toc md-toc'
    element.contentEditable = 'false'
    const content = element.appendChild(element.ownerDocument.createElement('ul'))
    content.className = 'md-toc-content'
    this.schedule(element, content, view)
    return element
  }
  updateDOM(dom: HTMLElement, view: EditorView) {
    const content = dom.querySelector<HTMLUListElement>('.md-toc-content')
    if (!content) return false
    this.schedule(dom, content, view)
    return true
  }
  private schedule(element: HTMLElement, content: HTMLUListElement, view: EditorView) {
    // 目录可见时再延迟刷新大纲，避免连续按键时每帧销毁重建 DOM 并在主线程全量解析。
    const win = view.dom.ownerDocument.defaultView!
    const prev = tocTimers.get(element)
    if (prev) win.clearTimeout(prev)
    tocTimers.set(element, win.setTimeout(() => {
      tocTimers.delete(element)
      if (!element.isConnected) return
      const items = this.outline().map(entry => {
        const item = element.ownerDocument.createElement('li')
        item.className = `toc-h${entry.level} md-toc-item md-toc-h${entry.level}`
        const link = item.appendChild(element.ownerDocument.createElement('a'))
        link.href = '#' + (entry.id ?? '')
        link.className = 'md-toc-inner'
        link.textContent = entry.title
        link.addEventListener('click', event => {
          event.preventDefault()
          this.jump(entry.from)
        })
        return item
      })
      content.replaceChildren(...items)
      view.requestMeasure()
    }, 160))
  }
  destroy(dom: HTMLElement) {
    const timer = tocTimers.get(dom)
    if (timer) {
      dom.ownerDocument.defaultView?.clearTimeout(timer)
      tocTimers.delete(dom)
    }
  }
}

function overlapsSelection(selection: EditorSelection, from: number, to: number) {
  return selection.ranges.some(range => range.from <= to && range.to > from)
}

function frontMatterEnd(doc: EditorState['doc'], viewportFrom: number) {
  if (viewportFrom >= 65_536 || doc.line(1).text.trimEnd() !== '---') return 0
  return frontMatter(doc.sliceString(0, Math.min(doc.length, 65_536)))?.[0].length ?? 0
}

function referenceName(node: MarkdownNode, doc: EditorState['doc']) {
  const label = node.getChild('LinkLabel')
  const [open, close] = node.getChildren('LinkMark')
  const text = label && label.to - label.from > 2 ? doc.sliceString(label.from + 1, label.to - 1)
    : open && close ? doc.sliceString(open.to, close.from) : ''
  return text.trim().replace(/\s+/g, ' ').toUpperCase()
}

function mediaSource(node: MarkdownNode, doc: EditorState['doc']) {
  if (node.to <= doc.lineAt(node.from).to) return doc.sliceString(node.from, node.to)
  // 多行引用的续行包含容器标记，独立渲染链接或图片时去掉这些前缀。
  const parts = []
  let from = node.from
  node.cursor().iterate(child => {
    if (child.name !== 'QuoteMark') return
    parts.push(doc.sliceString(from, child.from))
    from = child.to + Number(doc.sliceString(child.to, child.to + 1) === ' ')
  })
  parts.push(doc.sliceString(from, node.to))
  return parts.join('')
}

const replaceBlocks = StateEffect.define<ReturnType<typeof Decoration.set>>()
const blockPreviews = StateField.define<ReturnType<typeof Decoration.set>>({
  create: () => Decoration.none,
  update(previous, transaction) {
    for (const effect of transaction.effects) if (effect.is(replaceBlocks)) return effect.value
    const mapped = transaction.docChanged
      ? (transaction.annotation(cellEdit) ? previous : previous.update({
          filter: (from, to) => !transaction.changes.touchesRange(from, to),
        })).map(transaction.changes)
      : previous
    return transaction.selection && !transaction.startState.readOnly ? mapped.update({
      filter: (from, to, decoration) => !decoration.spec.editAsLines ||
        !overlapsSelection(transaction.newSelection, from, to),
    }) : mapped
  },
  provide: field => [EditorView.decorations.from(field), EditorView.atomicRanges.of(view => view.state.field(field))],
})

function visibleBlocks(view: EditorView, options: EditorOptions, cellInline: Extension) {
  const state = view.state
  const { doc } = state
  const ranges: Range<Decoration>[] = []
  const tree = syntaxTree(state)
  const start = doc.lineAt(view.viewport.from)
  const end = doc.lineAt(view.viewport.to)
  const yamlEnd = frontMatterEnd(doc, start.from)
  const previous = state.field(blockPreviews)
  const pinned = state.readOnly ? null : editingTable(view)
  let projectedFrom = start.from
  let projectedTo = end.to
  function insertDiagram(node: MarkdownNode) {
    const first = doc.lineAt(node.from)
    const text = node.getChildren('CodeText')
    const marker = node.getChild('CodeMark')!
    const fence = doc.sliceString(marker.from, marker.to)
    const code = text.map(part => doc.sliceString(part.from, part.to)).join('')
    // 引用和列表的容器标记保留在原文，只把图表代码交给渲染器。
    const source = `${fence}${fenceLanguage(node, doc)}\n${code}\n${fence}`
    const body = first.number < doc.lines && first.to < node.to ? doc.line(first.number + 1).from : first.to
    const offset = state.readOnly ? undefined : (text[0]?.from ?? body) - first.from
    projectedFrom = Math.min(projectedFrom, first.from)
    ranges.push(Decoration.widget({ widget: new Preview(source, options, 'diagram', offset), block: true, side: -1 }).range(first.from))
  }
  function insert(from: number, to: number, widget: WidgetType, editAsLines = false) {
    if (from >= to || (editAsLines && overlapsSelection(state.selection, from, to))) return
    let existing: Decoration | undefined
    previous.between(from, to, (start, end, decoration) => {
      const old = decoration.spec.widget
      if (start === from && end === to && decoration.spec.editAsLines === editAsLines
        && old?.constructor === widget.constructor && old.eq(widget)) existing = decoration
    })
    if (!existing && widget instanceof LiveBlock) {
      widget.height = Math.ceil(view.lineBlockAt(to).bottom - view.lineBlockAt(from).top)
    }
    projectedFrom = Math.min(projectedFrom, from)
    projectedTo = Math.max(projectedTo, to)
    ranges.push((existing ?? Decoration.replace({ block: true, widget, editAsLines })).range(from, to))
  }
  // 区块复用导出的语义标签，让主题的边框和留白按整个区块排版。
  if (yamlEnd > start.from) {
    const to = doc.lineAt(yamlEnd - 1).to
    const editOffset = state.readOnly ? undefined : Math.min(doc.line(1).to + 1, to)
    insert(0, to, new Preview(doc.sliceString(0, to), options, 'metadata', editOffset), editOffset !== undefined)
  }
  tree.iterate({
    from: start.from, to: end.to,
    enter(node) {
      const limit = previewLimits[node.name]
      if (!limit || node.from < yamlEnd) return
      if (isDiagramFence(node.node, doc)) {
        insertDiagram(node.node)
        return false
      }
      // 只替换完整块。缩进列表里的局部语法继续保留原本的行结构。
      const first = doc.lineAt(node.from)
      const last = doc.lineAt(node.to)
      const complete = node.from === first.from || node.node.parent?.name === 'Document'
      if (!complete || node.to !== last.to || (pinned && first.from < pinned.to && last.to > pinned.from)) return false
      if (last.to - first.from > limit) {
        insert(first.from, last.to, new LargePreview())
        return false
      }
      const source = doc.sliceString(first.from, last.to)
      if (node.name === 'Blockquote') {
        let hasInlinePreview = false
        node.node.cursor().iterate(child => {
          if (isDiagramFence(child.node, doc) || (!state.readOnly && (mediaNodes.has(child.name) || child.name === 'URL' || child.name === 'Emoji'))) hasInlinePreview = true
          return !hasInlinePreview
        })
        // 引用中的行内组件各自响应点击，保留它们周围的行结构。
        if (hasInlinePreview || (!state.readOnly && !source.matchAll(inlinePreviewPattern).next().done)) return
      }
      if (node.name === 'Table') insert(first.from, last.to, new LiveTable(source, options, state.readOnly, cellInline))
      else {
        let editOffset: number | undefined
        if (!state.readOnly && node.name === 'Blockquote') editOffset = /^[ \t]*>[ \t]?/.exec(first.text)?.[0].length
        if (!state.readOnly && (node.name === 'FencedCode' || node.name === 'CodeBlock')) {
          const text = node.node.getChild('CodeText')
          const body = first.number < doc.lines && first.to < last.to ? doc.line(first.number + 1).from : first.to
          const language = fenceLanguage(node.node, doc)
          if (!['mermaid', 'flowchart', 'sequence'].includes(language)) editOffset = (text?.from ?? body) - first.from
        }
        insert(first.from, last.to, new Preview(source, options, 'block', editOffset), editOffset !== undefined)
      }
      return false
    },
  })
  for (let line = start.number; line <= end.number; line++) {
    const first = doc.line(line)
    if (first.from < yamlEnd) continue
    const last = formulaBlockEnd(first, doc, tree)
    if (!last) continue
    if (ranges.some(range => range.from < last.to && range.to > first.from)) continue
    const editOffset = state.readOnly ? undefined : (first.number < doc.lines ? doc.line(first.number + 1).from - first.from : 0)
    insert(first.from, last.to, new Preview(doc.sliceString(first.from, last.to), options, 'block', editOffset), editOffset !== undefined)
    line = last.number
  }
  // 视窗移动时保留已投影的区块。CodeMirror 会回收离屏 DOM，同时保留量过的高度，
  // 避免表格离屏后变回多行源码，导致后续正文的位置反复变化。
  return previous.update({
    filterFrom: projectedFrom,
    filterTo: projectedTo,
    // 正在输入的表格保持原来的 DOM，避免卸载系统输入法。
    filter: (from, to, decoration) => from === pinned?.from && to === pinned?.to && decoration.spec.widget instanceof LiveTable,
    add: ranges,
    sort: true,
  })
}

function blockProjection(refresh: (view: EditorView) => void) {
  return ViewPlugin.fromClass(class {
    private frame = 0
    constructor(private view: EditorView) { this.schedule() }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged ||
          update.transactions.some(transaction => transaction.effects.some(effect => effect.is(refreshTable))) ||
          update.startState.readOnly !== update.state.readOnly ||
          syntaxTree(update.startState) !== syntaxTree(update.state)) this.schedule()
    }

    private schedule() {
      if (this.frame) return
      const view = this.view
      this.frame = view.dom.ownerDocument.defaultView!.requestAnimationFrame(() => {
        this.frame = 0
        refresh(view)
      })
    }

    destroy() { this.view.dom.ownerDocument.defaultView?.cancelAnimationFrame(this.frame) }
  })
}

export function liveInsertionPoint(view: EditorView, position: number) {
  // 大纲和 Home 定位到原文行首。编辑时把写入落点移到隐藏的标题、引用前缀之后。
  let cursor = position
  for (const ranges of view.state.facet(EditorView.atomicRanges)) {
    ranges(view).between(position, position, (from, to, decoration) => {
      if (from <= position && to > position && decoration.spec.leadingSyntax) cursor = Math.max(cursor, to)
    })
  }
  return cursor
}

function inlineDecoration(options: EditorOptions, outline?: () => OutlineEntry[], jump?: (from: number) => void) {
  return ViewPlugin.fromClass(class {
    decorations: ReturnType<typeof Decoration.set>
    atomic = Decoration.none
    private references?: { tree: MarkdownTree; entries: Map<string, string> }

    constructor(view: EditorView) { this.decorations = this.build(view) }

    update(update: ViewUpdate) {
      if (update.view.composing) {
        this.decorations = this.decorations.map(update.changes)
        this.atomic = this.atomic.map(update.changes)
      } else if (update.docChanged || update.viewportChanged || update.selectionSet
        || update.focusChanged || update.startState.readOnly !== update.state.readOnly || syntaxTree(update.startState) !== syntaxTree(update.state)) {
        this.decorations = this.build(update.view)
      }
    }

    private mediaDefinitions(node: MarkdownNode, doc: EditorState['doc'], tree: MarkdownTree) {
      const used = new Set<string>()
      node.cursor().iterate(child => {
        if (!mediaNodes.has(child.name) || child.node.getChild('URL')) return
        if (this.references?.tree !== tree) {
          const entries = new Map<string, string>()
          tree.iterate({ enter(definition) {
            if (definition.name !== 'LinkReference') return
            const key = referenceName(definition.node, doc)
            if (key && !entries.has(key)) entries.set(key, mediaSource(definition.node, doc))
          } })
          this.references = { tree, entries }
        }
        const definition = this.references.entries.get(referenceName(child.node, doc))
        if (definition) used.add(definition)
      })
      return used.size ? '\n\n' + [...used].join('\n') : ''
    }

    build(view: EditorView) {
      const { doc, selection, readOnly } = view.state
      let ranges: Range<Decoration>[] = []
      let atomic: Range<Decoration>[] = []
      const lineClasses = new Map<number, Set<string>>()
      const opaqueLines = new Set<number>()
      const active = (from: number, to: number) => selection.ranges.some(range => range.from <= to && range.to >= from)
      // 在链接或图片边界停留时仍显示预览，文档开头和整段选中时也保持排版。
      const editingInline = (from: number, to: number) => !readOnly && selection.ranges.some(range => range.empty
        ? from < range.head && range.head < to : from <= range.from && range.to <= to)
      const addLine = (from: number, name: string) => {
        if (!lineClasses.has(from)) lineClasses.set(from, new Set())
        lineClasses.get(from)!.add('live-' + name)
      }
      const mark = (from: number, to: number, name: string, tagName?: string) => {
        if (from < to) ranges.push(Decoration.mark({ class: 'live-' + name, tagName }).range(from, to))
      }
      const replace = (from: number, to: number, widget?: WidgetType, leadingSyntax = false) => {
        if (from >= to) return
        const range = Decoration.replace({ widget, leadingSyntax }).range(from, to)
        ranges.push(range)
        atomic.push(range)
      }
      const revealFormula = (from: number, to: number) => {
        // TeX 的反斜杠和上标也可能被识别为 Markdown。展开时保留可编辑的完整公式。
        const outside = (range: Range<Decoration>) => range.from < from || range.to > to
        ranges = ranges.filter(outside)
        atomic = atomic.filter(outside)
        mark(from, to, 'media-source')
      }
      // YAML 中的横线可能被增量语法树识别为标题标记。在装饰阶段先划定它的范围。
      const yamlEnd = outline ? frontMatterEnd(doc, view.viewport.from) : 0
      const tree = syntaxTree(view.state)
      const seen = new Set<string>()
      for (const visible of view.visibleRanges) {
        tree.iterate({
          from: visible.from, to: visible.to,
          enter: node => {
            const { from, to, name } = node
            if (name !== "Document" && to <= yamlEnd) return false
            const key = name + ':' + from + ':' + to
            if (seen.has(key)) return
            seen.add(key)
            const first = doc.lineAt(from)
            const parent = node.node.parent?.name
            const heading = /^(?:ATX|Setext)Heading([1-6])$/.exec(name)
            if (outline && heading && first.from >= visible.from) {
              addLine(first.from, 'h' + heading[1])
              if (from < first.to) ranges.push(Decoration.mark({ tagName: 'h' + heading[1] }).range(from, first.to))
            }
            if (outline && blocks[name]) {
              const last = doc.lineAt(to)
              const diagram = isDiagramFence(node.node, doc)
              const open = diagram && !readOnly && overlapsSelection(selection, first.from, last.to)
              for (let n = Math.max(first.number, doc.lineAt(visible.from).number); n <= doc.lineAt(Math.min(visible.to, to)).number; n++) {
                addLine(doc.line(n).from, blocks[name])
                if (name === 'FencedCode' || name === 'CodeBlock') opaqueLines.add(n)
                if (diagram && !open) addLine(doc.line(n).from, 'diagram-source-hidden')
              }
              // 图表代码展开时连同围栏一起显示，可直接修改语言、方向和各节点。
              if (diagram) return false
            }
            const footnote = name === 'Link' && doc.sliceString(from, from + 2) === '[^'
            const bareUrl = name === 'URL' && !parent?.match(/^(?:Link|Autolink|Image|LinkReference)$/)
            if (!footnote && (mediaNodes.has(name) || bareUrl) && to - from <= 128_000) {
              const definitions = this.mediaDefinitions(node.node, doc, tree)
              const isImage = name === 'Image'
              const hasPreview = bareUrl || Boolean(node.node.getChild('URL')) || Boolean(definitions)
              if (hasPreview) {
                const source = mediaSource(node.node, doc)
                const editing = editingInline(from, to)
                if (isImage && first.text.trim() === source) addLine(first.from, 'standalone-image')
                if (editing) {
                  mark(from, to, 'media-source')
                  const widget = new Preview(source, options, isImage ? 'image' : 'link-action', undefined, definitions)
                  ranges.push(Decoration.widget({ widget, side: 1 }).range(to))
                } else {
                  const offset = readOnly ? undefined : (node.node.getChild('LinkMark')?.to ?? from + 1) - from
                  const widget = new Preview(source, options, isImage ? 'image' : 'link', offset, definitions, true)
                  const last = doc.lineAt(to).number
                  // 行内装饰逐行收起，以保留跨行链接周围的换行和容器排版。
                  // 避开原子区间，让方向键从边界进入后可以直接修改原文。
                  for (let n = first.number; n <= last; n++) {
                    const line = doc.line(n)
                    const start = Math.max(from, line.from)
                    const end = Math.min(to, line.to)
                    if (start < end) ranges.push(Decoration.replace({ widget: n === first.number ? widget : undefined }).range(start, end))
                    if (n !== first.number && !doc.sliceString(end, line.to).trim()) addLine(line.from, 'markup-only')
                  }
                }
                return false
              }
              if (isImage) {
                mark(from, to, 'media-source')
                return false
              }
            }
            if (inlineTags[name] && from < to) {
              ranges.push(Decoration.mark({ tagName: inlineTags[name], class: 'live-' + name.toLowerCase() }).range(from, to))
            }
            // 与 HTML 导出共享行内标签，使同一套主题选择器命中实时文本。
            if (marks[name]) mark(Math.max(from, visible.from), Math.min(to, visible.to), marks[name], markTags[name])
            if (footnote) mark(from, to, 'footnote')
            // 目录插件使用引用定义标注旧目录的边界，标记只在源码中显示。
            if (name === 'LinkReference' && /^\[inkletter-toc-(begin|end)\]: #inkletter-toc-\1$/.test(first.text)) {
              replace(from, to)
              addLine(first.from, 'markup-only')
              return false
            }
            const setextMarker = outline && name === 'HeaderMark' && /^SetextHeading[12]$/.test(parent ?? '')
            const fenceMarker = outline && parent === 'FencedCode' && (name === 'CodeMark' || name === 'CodeInfo')
            if (setextMarker || fenceMarker) {
              if (setextMarker || /^\s*(?:```|~~~)/.test(first.text)) {
                // 单独一行的标记在实时视图中收起。光标移到该行时显示语法，方便编辑分隔符。
                if (view.state.readOnly || !active(first.from, first.to)) addLine(first.from, 'markup-only')
              } else replace(from, to)
              return false
            }
            if (markers.has(name) && (outline || !/^(?:HeaderMark|QuoteMark)$/.test(name))) {
              if (name === 'LinkMark') {
                mark(from, to, 'punctuation')
              } else if (to <= first.to) {
                const start = name === 'HeaderMark' && from > first.from && doc.sliceString(from - 1, from) === ' ' ? from - 1 : from
                const end = (name === 'HeaderMark' || name === 'QuoteMark') && doc.sliceString(to, to + 1) === ' ' ? to + 1 : to
                replace(start, end, undefined, start === first.from && (name === 'HeaderMark' || name === 'QuoteMark'))
              }
            }
            if (name === 'Escape') replace(from, from + 1)
            if (outline && name === 'ListMark' && /^[-+*]$/.test(doc.sliceString(from, to))) {
              const rest = doc.sliceString(to, first.to)
              const task = /^([ \t]+)\[[ xX]\]/.exec(rest)
              if (task) replace(from, to + task[1].length)
              else replace(from, to, new Bullet())
            }
            if (outline && name === 'TaskMarker') {
              addLine(first.from, 'task')
              replace(from, to, new TaskCheckbox(from, /x/i.test(doc.sliceString(from, to)), view.state.readOnly))
            }
            if (name === 'URL' && node.node.parent?.name.match(/^(Link|Autolink)$/)) {
              const raw = doc.sliceString(from, to).replace(/^<|>$/g, '')
              const url = node.node.parent.name === 'Autolink' && /^[^:@]+@/.test(raw) ? 'mailto:' + raw : raw
              if (safeUrl(url)) {
                const parent = node.node.parent
                const label = parent.name === 'Autolink' ? node.node : parent.getChildren('LinkMark')[1]
                const start = parent.name === 'Autolink' ? from : parent.from + 1
                const end = parent.name === 'Autolink' ? to : label?.from
                if (end !== undefined && end > start) {
                  ranges.push(Decoration.mark({
                    tagName: 'a', class: 'live-link-label', attributes: { 'data-markdown-url': url },
                  }).range(start, end))
                  if (parent.to <= first.to) {
                    replace(parent.from, start)
                    replace(end, parent.to)
                  }
                }
              }
            }
            if (name === 'Link' && node.node.getChild('LinkLabel') && to <= first.to) {
              const [opening, closing] = node.node.getChildren('LinkMark')
              if (opening && closing) {
                replace(from, opening.to)
                replace(closing.from, to)
              }
            }
            if (name === 'Emoji' && to <= first.to && to - from <= 4096) {
              if (!editingInline(from, to)) ranges.push(Decoration.replace({
                widget: new Preview(doc.sliceString(from, to), options, 'inline', readOnly ? undefined : 1),
              }).range(from, to))
              return false
            }
          },
        })
      }

      const scanned = new Set<number>()
      for (const visible of view.visibleRanges) {
        for (let n = doc.lineAt(visible.from).number; n <= doc.lineAt(visible.to).number; n++) {
          if (scanned.has(n) || opaqueLines.has(n)) continue
          scanned.add(n)
          const line = doc.line(n)
          if (line.from < yamlEnd) {
            addLine(line.from, 'yaml')
            continue
          }
          if (line.length > 8192) continue
          if (formulaDelimiter.test(line.text)) {
            const last = outline && formulaBlockEnd(line, doc, tree)
            if (last) {
              if (!readOnly && overlapsSelection(selection, line.from, last.to)) {
                revealFormula(line.from, last.to)
                for (let current = n; current <= last.number; current++) lineClasses.delete(doc.line(current).from)
              }
              n = last.number
            }
            continue
          }
          const editing = !readOnly && active(line.from, line.to)
          if (!editing && outline && jump && /^\s*\[toc\]\s*$/i.test(line.text)) {
            addLine(line.from, 'toc-line')
            replace(line.from, line.to, new Toc(outline, jump, doc))
          }
          if (/^\s*\[\^[^\]]+\]:/.test(line.text)) addLine(line.from, 'footnote')
          if (!editing && !line.text.trim()) addLine(line.from, 'empty')
          for (const match of line.text.matchAll(inlinePreviewPattern)) {
            let escapes = 0
            while (line.text[match.index - 1 - escapes] === '\\') escapes++
            if (escapes % 2) continue
            const from = line.from + match.index
            const to = from + match[0].length
            let node = tree.resolveInner(from, 1)
            while (node.parent && !/^(?:InlineCode|Image|Link|Autolink|URL)$/.test(node.name)) node = node.parent
            if (node.parent) continue
            if (editingInline(from, to)) revealFormula(from, to)
            else {
              const offset = match[0].startsWith('$') ? 1 : match[0].startsWith('<') ? 3 : 2
              const widget = new Preview(match[0], options, 'inline', readOnly ? undefined : offset)
              ranges.push(Decoration.replace({ widget }).range(from, to))
            }
          }
        }
      }
      for (const [from, classes] of lineClasses) {
        if (classes.has('live-task')) classes.add('md-task-list-item')
        ranges.push(Decoration.line({ class: [...classes].join(' ') }).range(from))
      }
      this.atomic = Decoration.set(atomic, true)
      return Decoration.set(ranges, true)
    }
  }, {
    decorations: value => value.decorations,
    provide: plugin => EditorView.atomicRanges.of(view => view.plugin(plugin)?.atomic ?? Decoration.none),
  })
}

export function liveDecoration(options: EditorOptions, outline: () => OutlineEntry[], jump: (from: number) => void) {
  const cellInline = inlineDecoration(options)
  function refreshBlocks(view: EditorView) {
    if (view.composing) return
    const before = view.state.field(blockPreviews)
    const next = visibleBlocks(view, options, cellInline)
    if (!RangeSet.eq([before], [next])) {
      view.dispatch({ effects: replaceBlocks.of(next), annotations: Transaction.addToHistory.of(false) })
    }
  }
  const extensions = [
    blockPreviews, blockProjection(refreshBlocks), inlineDecoration(options, outline, jump),
    EditorView.inputHandler.of((view, from, to, text, insert) => {
      if (from !== to || !text || !view.state.selection.main.empty) return false
      const point = liveInsertionPoint(view, from)
      if (point === from) return false
      const content = view.state.toText(text)
      view.dispatch({
        changes: { from: point, insert: content },
        selection: { anchor: point + content.length },
        userEvent: insert().annotation(Transaction.userEvent),
        scrollIntoView: true,
      })
      return true
    }),
  ]
  return { extensions, refreshBlocks }
}
