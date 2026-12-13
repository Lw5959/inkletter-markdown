import { getCurrentWindow } from '@tauri-apps/api/window'
import { invoke } from '@tauri-apps/api/core'
import { el } from './helpers'

type Options = {
  title: string
  width: number
  height: number
  modal?: boolean
  onClose: () => void
}

let modalWindows = 0
let wasInert = false

/** 在同源的原生子窗口挂载非模态工具面板；模态弹窗直接走窗内对话框，避免同步 window.open 阻塞主界面。 */
export function openDesktopWindow(content: HTMLElement, options: Options) {
  if (!Reflect.get(window, '__INKLETTER_DESKTOP_WINDOWS__') || options.modal) return null
  const width = Math.min(options.width, screen.availWidth)
  const height = Math.min(options.height, screen.availHeight)
  const label = 'panel-' + crypto.randomUUID()
  const kind = options.modal ? 'inkletter-modal' : 'inkletter-tool'
  // WebKitGTK 不提供 window.open 的宽高，尺寸与窗口标识一并传给原生入口。
  const child = window.open(`about:blank#${kind}/${label}/${width}/${height}`, '_blank', 'popup')
  if (!child) return null
  const destroy = () => void invoke('desktop_panel_close', { label }).catch(() => {
    if (!child.closed) child.close()
  })
  const doc = child.document
  if (!doc.body) { destroy(); return null }
  doc.title = options.title
  doc.documentElement.lang = document.documentElement.lang || 'zh-CN'
  doc.documentElement.classList.add('yy-native-panel')
  const styleLoads: Promise<void>[] = []
  for (const style of document.head.querySelectorAll('style, link[rel="stylesheet"]')) {
    const copy = doc.importNode(style, true)
    if (style instanceof HTMLLinkElement) {
      const link = copy as HTMLLinkElement
      link.href = style.href
      styleLoads.push(new Promise<void>(resolve => {
        link.addEventListener('load', () => resolve(), { once: true })
        link.addEventListener('error', () => resolve(), { once: true })
      }))
    }
    doc.head.append(copy)
  }
  const syncTheme = () => {
    const root = document.documentElement
    doc.documentElement.style.cssText = root.style.cssText
    for (const name of ['data-inkletter-theme', 'data-inkletter-appearance', 'data-inkletter-motion']) {
      const value = root.getAttribute(name)
      if (value === null) doc.documentElement.removeAttribute(name)
      else doc.documentElement.setAttribute(name, value)
    }
  }
  syncTheme()
  const observer = new MutationObserver(syncTheme)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: [
    'style', 'data-inkletter-theme', 'data-inkletter-appearance', 'data-inkletter-motion',
  ] })
  const host = el('div', { className: 'yy-shell yy-native-panel-host' }, content)
  doc.body.replaceChildren(host)
  const owner = options.modal ? document.getElementById('app') : null
  if (owner) {
    if (!modalWindows) wasInert = owner.inert
    modalWindows++
    owner.inert = true
  }
  let closed = false
  let unlisten: (() => void) | undefined
  const end = (notify: boolean) => {
    if (closed) return
    closed = true
    observer.disconnect()
    unlisten?.()
    window.clearInterval(watcher)
    child.removeEventListener('pagehide', nativeClose)
    if (owner && --modalWindows === 0) owner.inert = wasInert
    destroy()
    if (notify) options.onClose()
  }
  const nativeClose = () => end(true)
  const watcher = window.setInterval(() => { if (child.closed) nativeClose() }, 300)
  child.addEventListener('pagehide', nativeClose, { once: true })
  // 系统关闭按钮从原生窗口事件回传，恢复编辑区焦点和弹窗状态。
  void getCurrentWindow().listen<string>('inkletter:panel-closed', ({ payload }) => {
    if (payload === label) nativeClose()
  }).then(stop => { if (closed) stop(); else unlisten = stop }).catch(() => {})
  // 等调用方完成 showModal、样式表加载并同步一次布局后再显示原生子窗，避免弹出空白白屏窗体。
  const reveal = () => {
    if (closed) return
    void doc.documentElement.offsetHeight
    const show = () => {
      if (!closed) void invoke('desktop_panel_show', { label, title: options.title }).catch(() => {})
    }
    if (typeof child.requestAnimationFrame === 'function') {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        show()
      }
      const frameTimer = window.setTimeout(done, 40)
      child.requestAnimationFrame(() => {
        window.clearTimeout(frameTimer)
        done()
      })
    } else {
      show()
    }
  }
  void Promise.resolve().then(() => {
    if (!styleLoads.length) {
      reveal()
      return
    }
    let timer = 0
    void Promise.race([
      Promise.all(styleLoads),
      new Promise<void>(resolve => { timer = window.setTimeout(resolve, 400) }),
    ]).finally(() => {
      window.clearTimeout(timer)
      reveal()
    })
  })
  return {
    child,
    host,
    close: () => end(false),
    setHeight: (height: number) => {
      if (!closed) void invoke('desktop_panel_resize', { label, height }).catch(() => {})
    },
  }
}
