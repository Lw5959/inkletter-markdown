import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import '../dialogs.css'
import './about-dialog.css'
import { el } from './helpers'
import { bindContextMenu, closeContextMenu, copyCommand, selectedText, type ContextItem } from './context-menu'
import { dismissOnBackdrop } from './dialog-dismiss'
import { openDesktopWindow } from './desktop-window'
import type { createPages } from './pages'

const AUTHOR = 'Lw (Lw5959)'
const REPOSITORIES = [
  { label: 'GitHub', url: 'https://github.com/Lw5959/inkletter-markdown' },
  { label: 'Gitee', url: 'https://gitee.com/Lw5959/inkletter-markdown' },
] as const

const aboutWindows = new WeakMap<Document, HTMLDialogElement>()
type AboutPages = Pick<ReturnType<typeof createPages>, 'open'>

/** 展示墨笺的版本、作者和开源仓库信息；桌面端复用单实例子窗口，移动端推入独立页面。 */
export function showAbout(pages?: AboutPages) {
  if (!pages && aboutWindows.has(document)) {
    const existing = aboutWindows.get(document)
    existing?.ownerDocument.defaultView?.focus()
    existing?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
    return
  }

  const previous = pages ? null : document.activeElement
  const dialog = pages ? null : el('dialog', { className: 'app-dialog yy-about-dialog', attrs: { 'aria-label': '关于墨笺' } })
  const panel = dialog ?? el('div', { className: 'yy-mobile-brief-page yy-about-page' })
  let popup: ReturnType<typeof openDesktopWindow> = null
  let dismissed = false
  const active = () => !dismissed && (dialog?.open ?? panel.isConnected)
  const closeDialog = () => {
    if (!dialog || dismissed) return
    dismissed = true
    closeContextMenu(dialog.ownerDocument)
    aboutWindows.delete(document)
    if (popup) {
      popup.close()
    } else {
      if (dialog.open) dialog.close()
      dialog.remove()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }

  const version = el('p', { className: 'yy-about-version', text: '正在读取当前版本…' })
  const notice = el('p', { className: 'yy-about-notice', attrs: { role: 'status', hidden: '' } })
  const repoList = el('div', { className: 'yy-about-links' })
  for (const repo of REPOSITORIES) {
    const link = el('a', {
      className: 'yy-about-link',
      text: repo.url,
      attrs: { href: repo.url, rel: 'noopener noreferrer', target: '_blank' },
    })
    repoList.append(el('div', { className: 'yy-about-link-row' },
      el('span', { className: 'yy-about-link-label', text: repo.label }), link))
  }

  const meta = el('dl', { className: 'yy-about-meta' },
    el('dt', { text: '作者' }),
    el('dd', { text: AUTHOR }),
    el('dt', { text: '开源地址' }),
    el('dd', {}, repoList),
    el('dt', { text: '开源协议' }),
    el('dd', { text: 'MIT License' }),
  )

  const header = el('div', { className: 'yy-about-header' },
    el('h3', { text: '墨笺 Markdown' }),
    version,
    el('p', { className: 'yy-about-summary', text: '离线优先的跨平台 Markdown 编辑器。' }),
  )

  const body = el('div', { className: 'yy-about-body' }, header, meta, notice)
  if (dialog) dialog.append(el('h2', { text: '关于墨笺' }))
  const dismiss = el('button', { type: 'button', className: 'app-dialog-primary', text: '关闭', attrs: { autofocus: '' } })
  dismiss.hidden = !dialog
  panel.append(body, el('div', { className: 'app-dialog-actions' }, dismiss))

  panel.addEventListener('click', event => {
    const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null
    if (!anchor) return
    event.preventDefault()
    const url = anchor.getAttribute('href')
    if (!url) return
    notice.hidden = true
    void invoke('visit_link', { url }).catch(() => {
      if (!active()) return
      notice.textContent = '无法打开链接，请检查系统浏览器设置。'
      notice.hidden = false
    })
  })

  void getVersion().then(value => {
    if (!active()) return
    version.textContent = '版本 ' + value
  }).catch(() => {
    if (!active()) return
    version.hidden = true
  })

  if (dialog) {
    bindContextMenu(meta, '关于信息操作', target => {
      const link = target.closest<HTMLAnchorElement>('a[href]')
      const text = selectedText(meta)
      const commands: ContextItem[] = []
      if (link) {
        commands.push(
          { label: '打开链接', run: () => link.click() },
          copyCommand('复制链接地址', link.getAttribute('href')!, meta),
        )
      }
      if (text) commands.push(copyCommand('复制所选文字', text, meta))
      return commands
    })
    dismiss.onclick = closeDialog
    dialog.addEventListener('keydown', event => event.stopPropagation())
    dialog.addEventListener('cancel', event => {
      event.preventDefault()
      closeDialog()
    })
    popup = openDesktopWindow(dialog, { title: '关于墨笺', width: 560, height: 460, modal: true, onClose: closeDialog })
    if (!popup) {
      dismissOnBackdrop(dialog)
      document.body.append(dialog)
    }
    aboutWindows.set(document, dialog)
    dialog.addEventListener('close', closeDialog, { once: true })
    dialog.showModal()
  } else {
    pages?.open('关于墨笺', panel)
  }
}
