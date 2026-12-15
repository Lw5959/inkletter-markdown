import type { Editor, ShellAction, TableContext } from '../contracts'
import { bindContextMenu, copyCommand, type ContextItem } from './context-menu'
import { icons } from './icons'
import { bindImageCopy, copyImage } from './image-clipboard'
import { TABLE_COMMANDS, type ShortcutRegistry } from './shortcuts'

export function bindEditorMenu(paper: HTMLElement, options: {
  editor: () => Editor | undefined
  shortcuts: ShortcutRegistry
  dispatch: (action: ShellAction) => void
  formatting: () => ContextItem[]
  find: (replace: boolean) => void
  preview: (name: string, src: string) => void
  addToAi: () => void
  notify: (message: string) => void
}) {
  const copySelectedImage = bindImageCopy(paper, options.editor, options.notify)
  function tableItems(table: TableContext) {
    return TABLE_COMMANDS.map(command => {
      if (!command) return null
      const { label, operation } = command
      const shortcut = options.shortcuts.getLabel(`table.${operation}`)
      if (operation === 'copy') return { ...copyCommand(label, table.markdown, paper, options.notify), shortcut }
      return { label, shortcut, disabled: !table.canRun(operation), run: () => { table.run(operation) } }
    })
  }

  const handle = (target: Element) => target.closest<HTMLButtonElement>('.live-table-actions')
  const open = bindContextMenu(paper, '文档编辑操作', (target, point) => {
    const editor = options.editor()
    if (!editor) return []
    const button = handle(target)
    if (button) {
      // 整表入口靠近最右侧表头，行列命令以这格为基准，整表选区供剪切和复制使用。
      const header = button.closest('.live-table-frame')?.querySelector('tr')?.lastElementChild
      if (!header) return []
      target = header
    }
    const table = editor.tableAt(target)
    if (button) table?.select()
    const context = editor.contextAt(target, button ? undefined : point)
    const tableMenu = table ? { label: '表格', items: tableItems(table) } : null
    if (!context) return tableMenu ? [tableMenu] : []
    const { media, link, image, readonly, selected } = context
    const run = (action: ShellAction) => () => { editor.focus(); options.dispatch(action) }
    const items: ContextItem[] = []
    if (context.editDiagram) items.push({ label: '编辑图表', icon: icons.edit, run: context.editDiagram })
    const cell = target.closest<HTMLElement>('.live-table-preview :is(td, th)')
    if (cell && !readonly) items.push({ label: '编辑单元格', icon: icons.edit, run: () => cell.click() })
    if (tableMenu) items.push(tableMenu)
    if (image) items.push(
      { label: '复制图片', icon: icons.copy, run: () => copyImage(image.src, options.notify) },
      { label: '预览图片', icon: icons.image, run: () => options.preview(image.name, image.src) },
    )
    if (link) items.push({ label: '打开链接', run: link.open }, copyCommand('复制链接地址', link.url, paper, options.notify))
    if (media) items.push({ label: media.image ? '选中图片原文' : '选中链接原文', icon: icons.edit, run: media.select })
    if (items.length) items.push(null)
    if (!readonly) {
      items.push(
        { label: '撤销', icon: icons.undo, disabled: !context.canUndo, run: run({ type: 'undo' }) },
        { label: '重做', icon: icons.redo, disabled: !context.canRedo, run: run({ type: 'redo' }) }, null,
        { label: '剪切', disabled: !selected, run: run({ type: 'cut' }) },
      )
    }
    if (!image) items.push({ label: '复制', icon: icons.copy, disabled: !selected, run: () => {
      if (!copySelectedImage()) run({ type: 'copy-markdown' })()
    } })
    items.push({ label: '复制为 HTML', disabled: !selected, run: run({ type: 'copy-html' }) })
    if (!readonly) items.push(
      { label: '粘贴', run: run({ type: 'paste' }) },
      { label: '粘贴为纯文本', run: run({ type: 'paste-plain' }) },
    )
    items.push({ label: '全选', run: context.selectAll }, null, { label: '查找…', icon: icons.search, run: () => options.find(false) })
    if (!readonly) items.push(
      { label: '查找与替换…', run: () => options.find(true) }, null,
      ...options.formatting(),
    )
    if (selected) items.push(null, { label: '添加选区到 AI', icon: icons.sparkles, run: options.addToAi })
    return items
  }, target => handle(target) ?? paper)
  paper.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return
    const button = handle(event.target)
    if (button) open(event, button)
  })
}
