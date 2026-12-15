import { invoke } from '@tauri-apps/api/core'
import { builtinThemes } from './builtin-themes'
import type { DocumentPosition, EditorFormat, EditorMode, Presentation, Selection } from './contracts'
import { count, find, lineOffset } from './document-tools'
import { browseHistory, keepCurrentVersion } from './document-history'
import { createEditor, warmRenderer } from './editor'
import { assetPath, localImage, relativeReferences, relativeResource, rewriteReferences } from './images'
import { safeUrl } from './editor/render'
import { createMobileMotion } from './mobile-motion'
import type { MobileServicePage, MobileServiceSettings, createMobileServices } from './mobile-services'
import { installMobileViewport } from './mobile-viewport'
import { checkPublishedPackage } from './release-updates'
import { createAppearance } from './ui/appearance'
import { createDocumentTabs } from './ui/document-tabs'
import { cancelDialog } from './ui/dialog-dismiss'
import { FindBar } from './ui/find-bar'
import { copyTextToClipboard, el } from './ui/helpers'
import { icons } from './ui/icons'
import { bindImageCopy, copyImage } from './ui/image-clipboard'
import { createImagePreview } from './ui/image-preview'
import { createPages } from './ui/pages'
import { TABLE_COMMANDS } from './ui/shortcuts'
import { showAutomaticUpdate, showUpdate, type UpdatePreferences, type UpdateSource } from './ui/update-dialog'
import { showAbout } from './ui/about-dialog'
import './ui/shell.css'
import './ui/motion.css'
import './mobile.css'

type Origin = { uri: string; name: string; bom: boolean; version: string; writable: boolean }
type Document = Origin & { text: string }
type Draft = { origin: Origin | null; text: string; selection: Selection; mode?: EditorMode; scroll?: number }
type WorkspaceFile = { uri: string; name: string; path: string; kind?: 'image' }
type WorkspaceListing = { entries: WorkspaceFile[]; truncated?: boolean; unreadable?: number }
type RecentFile = { uri: string; name: string }
type Session = { theme: string; animations: boolean; autoCheckUpdates?: boolean; remoteImages?: boolean; mode: EditorMode; draft?: Draft; recoveries?: Draft[];
  recent?: RecentFile[]; workspace?: string; presentation?: Presentation; services?: MobileServiceSettings;
  restoreTabs?: boolean; tabs?: MobileSessionTab[]; activeUri?: string }
type MobileSessionTab = { uri: string; position: DocumentPosition; mode: EditorMode }
type MobileTab = { origin: Origin | null; saved: string; draft: Draft | null; position: DocumentPosition; mode: EditorMode; readonly: boolean; restore: () => void }
type PageRow = { label: string; icon?: string; checked?: boolean; disabled?: boolean; indent?: number; action: (button: HTMLButtonElement) => void }
type BackGesture = { phase: 'start' | 'progress' | 'cancel'; progress: number; edge: 'left' | 'right' }

const recentLimit = 12

let origin: Origin | null = null
let saved = ''
let mode: EditorMode = 'live'
let theme = 'default'
let animations = true
let autoCheckUpdates = false
let remoteImages = false
let hasDocument = false
let recoveries: Draft[] = []
let recent: RecentFile[] = []
let workspace: string | undefined
let workspaceFiles: { root: string; request: Promise<WorkspaceListing> } | undefined
const imageSources = new Map<string, Promise<string>>()
const inactiveTabs = new Map<number, MobileTab>()
let activeTab = 1
let nextTab = 1
let restoreTabs = false
let restoringTabs = false
let presentation: Presentation = { focus: false, typewriter: false, spellcheck: false }
let serviceSettings: MobileServiceSettings = {}
let services: ReturnType<typeof createMobileServices> | undefined
let documentId = 0
let dirty = false
let replacing = false
let busy = false
let started = false
let pendingExternalOpen = false
let revision = 0
let timer = 0
let pending = Promise.resolve()
let backState = ''
let backUpdate = Promise.resolve()

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
const motion = createMobileMotion(reducedMotion)

const title = el('h1', { className: 'yy-mobile-title' })
const detail = el('p', { className: 'yy-mobile-detail', attrs: { role: 'status' } })
const paper = el('main', { className: 'yy-paper document-theme', attrs: { 'aria-label': 'Markdown 编辑器' } })
const host = el('div')
paper.append(host)
const themeStyle = document.head.appendChild(el('style'))
const editor = createEditor(host, {
  onChange: () => {
    if (replacing) return
    revision++
    const current = editor.getMarkdown()
    // 撤销回已保存内容时恢复清洁状态，避免持续显示未保存并反复写盘。
    dirty = !!origin ? current !== saved : current !== ''
    refresh()
    scheduleCheckpoint()
  },
  onSelectionChange: () => { if (!replacing && restoreTabs && hasDocument) scheduleCheckpoint() },
  resolveImage: resolveMobileImage,
  onOpenLink: url => operate(() => followLink(url)),
})
paper.addEventListener('scroll', () => { if (!replacing && restoreTabs && hasDocument) scheduleCheckpoint() }, { passive: true })

const fileOpen = iconButton('打开文件', icons.folderOpen, () => operate(openFile))
const fileSave = iconButton('保存文档', icons.save, () => operate(() => writeDocument(false)))
const headerControls = () => [iconButton('文档主题', icons.palette, showThemes), iconButton('更多操作', icons.more, showActions)]
const editorControls = headerControls()
const homeControls = headerControls()
const homeDetail = el('p', { className: 'yy-mobile-detail', attrs: { role: 'status', hidden: '' } })
const header = screenHeader(title, detail, [fileOpen, fileSave, ...editorControls])
const homeHeader = screenHeader(el('h1', { className: 'yy-mobile-title', text: '墨笺' }), homeDetail, homeControls)
const canvas = document.createElement('canvas')
canvas.width = canvas.height = 1
const colorPixel = canvas.getContext('2d', { willReadFrequently: true })
let barStyle = ''
const appearance = createAppearance(paper, { onApply: syncSystemBars })

const live = modeButton('实时', 'live')
const source = modeButton('源码', 'source')
const finder = new FindBar({
  dispatch(action) {
    if (action.type === 'find') {
      if (action.operation.startsWith('replace') && presentation.readonly) {
        refresh('请先关闭只读模式')
        return
      }
      try { refresh(find(editor, action.query, action.operation)) }
      catch (error) { report(error) }
    }
  },
  onClose: () => editor.focus(),
  getSelectionText: () => {
    const { anchor, head } = editor.getSelection()
    if (anchor === head) return ''
    return editor.getMarkdown().slice(Math.min(anchor, head), Math.max(anchor, head))
  },
})
const stage = el('div', { className: 'yy-mobile-stage' }, paper, finder.element)
const footer = el('footer', { className: 'yy-mobile-footer yy-chrome' },
  el('div', { className: 'yy-mobile-modes', attrs: { role: 'group', 'aria-label': '编辑模式' } }, live, source),
  el('div', { className: 'yy-mobile-tools', attrs: { role: 'group', 'aria-label': '编辑工具' } },
    iconButton('大纲', icons.outline, showOutline), iconButton('查找替换', icons.search, () => finder.open(true)),
    iconButton('撤销', icons.undo, () => editor.undo()), iconButton('重做', icons.redo, () => editor.redo())))

function launchButton(label: string, icon: string, action: () => void, primary = false) {
  const button = el('button', { className: 'yy-mobile-launch-button', type: 'button', text: label,
    attrs: primary ? { 'data-primary': 'true' } : {} })
  button.prepend(el('span', { className: 'yy-mobile-row-icon', html: icon }))
  button.addEventListener('click', action)
  return button
}

const chooseFile = launchButton('打开文件', icons.folderOpen, () => operate(openFile), true)
const createFile = launchButton('新建 Markdown', icons.filePlus, () => operate(newDocument))
const workspaceButton = launchButton('打开工作区', icons.folder, () => operate(showWorkspace))
const recoverFiles = launchButton('恢复草稿', icons.undo, showRecoveries)
const landingList = el('div', { className: 'yy-mobile-recent-list' })
const landingRecent = el('section', { className: 'yy-mobile-landing-recent', attrs: { 'aria-labelledby': 'yy-mobile-recent-title' } },
  el('h2', { text: '最近打开', attrs: { id: 'yy-mobile-recent-title' } }), landingList)
const landing = el('main', { className: 'yy-mobile-landing yy-chrome', attrs: { 'aria-label': '文件入口' } },
  el('div', { className: 'yy-mobile-launch-content' },
    el('div', { className: 'yy-mobile-launch-actions' }, chooseFile, createFile, workspaceButton, recoverFiles), landingRecent))
const fileActions = [fileOpen, fileSave, ...editorControls, ...homeControls, chooseFile, createFile, workspaceButton, recoverFiles]
const homeScreen = el('div', { className: 'yy-mobile-screen yy-mobile-home' }, homeHeader, landing)
const tabs = createDocumentTabs(id => operate(() => switchTab(id)), id => operate(() => closeTab(id)))
const editorScreen = el('div', { className: 'yy-mobile-screen yy-mobile-editor', attrs: { hidden: '' } }, header, tabs.element, stage, footer)
const documentArea = el('div', { className: 'yy-mobile-document-area' }, homeScreen, editorScreen)
const pages = createPages(documentArea, undefined, (current, direction) => {
  motion.enter(current ?? (hasDocument ? editorScreen : homeScreen), direction)
  syncBackNavigation()
})
document.body.classList.add('yy-android')
document.querySelector('#app')!.replaceChildren(el('div', { className: 'yy-shell yy-mobile' }, documentArea, pages.element))
installMobileViewport(paper)
bindImageCopy(paper, () => editor, refresh)
bindLongPress()

function screenHeader(heading: HTMLElement, status: HTMLElement, controls: HTMLButtonElement[]) {
  return el('header', { className: 'yy-mobile-header yy-chrome' },
    el('div', { className: 'yy-mobile-heading' }, heading, status),
    el('nav', { className: 'yy-mobile-tools', attrs: { 'aria-label': '文件操作' } }, ...controls))
}

function iconButton(label: string, icon: string, onClick: () => void) {
  const button = el('button', { className: 'yy-mobile-icon', type: 'button', html: icon, title: label, attrs: { 'aria-label': label } })
  button.addEventListener('click', onClick)
  return button
}

function modeButton(label: string, value: EditorMode) {
  const button = el('button', { className: 'yy-mobile-mode', type: 'button', text: label })
  button.addEventListener('click', () => {
    setMode(value)
    scheduleCheckpoint()
  })
  return button
}

function setMode(value: EditorMode) {
  mode = value
  paper.dataset.mode = value
  editor.setMode(value)
  live.setAttribute('aria-pressed', String(value === 'live'))
  source.setAttribute('aria-pressed', String(value === 'source'))
}

function refresh(message?: string) {
  const name = origin?.name ?? '未命名.md'
  const status = message ?? (dirty ? '有未保存的编辑' : origin ? (origin.writable ? '已保存' : '只读文件') : hasDocument ? '尚未保存' : '')
  const visibleDetail = hasDocument ? detail : homeDetail
  if (title.textContent !== name) title.textContent = name
  if (visibleDetail.textContent !== status) visibleDetail.textContent = status
  tabs.render(hasDocument ? [{ id: activeTab, title: name, dirty }, ...[...inactiveTabs].map(([id, tab]) => ({
    id, title: tab.origin?.name ?? '未命名.md', dirty: !!tab.draft,
  }))].sort((a, b) => a.id - b.id) : [], activeTab)
  visibleDetail.hidden = !status
  if (editorScreen.hidden === hasDocument) {
    editorScreen.hidden = !hasDocument
    homeScreen.hidden = hasDocument
    if (!pages.active) motion.enter(hasDocument ? editorScreen : homeScreen, hasDocument ? 'forward' : 'back')
  }
  recoverFiles.hidden = !recoveries.length
  landingList.inert = busy
  for (const button of fileActions) button.disabled = busy
  syncBackNavigation()
}

function reason(error: unknown) {
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && 'message' in error) return String(error.message)
  return String(error)
}

function report(error: unknown) { refresh(reason(error)) }

function syncSystemBars() {
  if (!colorPixel) return
  const visibleHeader = hasDocument ? header : homeHeader
  colorPixel.clearRect(0, 0, 1, 1)
  colorPixel.fillStyle = getComputedStyle(visibleHeader).backgroundColor
  colorPixel.fillRect(0, 0, 1, 1)
  const color = '#' + Array.from(colorPixel.getImageData(0, 0, 1, 1).data).slice(0, 3).map(value => value.toString(16).padStart(2, '0')).join('')
  const light = document.documentElement.dataset.inkletterAppearance !== 'dark'
  if (barStyle === color + light) return
  barStyle = color + light
  void invoke('android_appearance', { light, color }).catch(() => { barStyle = '' })
}

function setTheme(value: string) {
  const current = builtinThemes.find(item => item.id === value)
  theme = current?.id ?? 'default'
  themeStyle.textContent = current?.styles.join('\n') ?? ''
  appearance.select(current)
  syncSystemBars()
}

function setAnimations(value: boolean) {
  animations = value
  document.documentElement.dataset.inkletterMotion = value ? 'on' : 'off'
  if (!motion.enabled()) motion.reset()
  syncBackNavigation()
}

function syncBackNavigation() {
  const enabled = !!pages.active || hasDocument || busy
  const animated = motion.enabled()
  const next = `${enabled}:${animated}`
  if (backState === next) return
  backState = next
  // 动画偏好和页面状态可能连续变化，按顺序更新原生回调的启用状态。
  backUpdate = backUpdate.then(() => invoke<void>('android_back_navigation', { enabled, animated })).catch(() => {
    if (backState === next) backState = ''
  })
}

function showDocument(value: Document | null, draft?: Draft, opened = true) {
  replacing = true
  try {
    finder.close()
    if (value) {
      const { text, ...metadata } = value
      origin = metadata
      saved = text
      rememberOpened(metadata)
    } else {
      origin = null
      saved = ''
    }
    if (draft) origin = draft.origin
    if (presentation.readonly) {
      presentation = { ...presentation, readonly: false }
      editor.setPresentation(presentation)
    }
    imageSources.clear()
    editor.setMarkdown(draft?.text ?? saved)
    if (draft) {
      if (draft.mode) setMode(draft.mode)
      editor.restorePosition({ ...draft.selection, scroll: draft.scroll ?? 0 })
    }
    dirty = !!draft
    hasDocument = opened
    documentId++
    revision++
    services?.documentChanged()
  } finally { replacing = false }
  refresh()
}

function currentDraft(): Draft | null {
  if (!dirty) return null
  const { scroll, ...selection } = editor.getPosition()
  return { origin, text: editor.getMarkdown(), selection, mode, scroll }
}

function captureTab() {
  if (!hasDocument) return
  inactiveTabs.set(activeTab, { origin, saved, draft: currentDraft(), position: editor.getPosition(), mode,
    readonly: !!presentation.readonly, restore: editor.captureBuffer().restore })
}

function displayTab(id: number, keepCurrent = true) {
  const tab = inactiveTabs.get(id)
  if (!tab) return
  inactiveTabs.delete(id)
  if (keepCurrent) captureTab()
  activeTab = id
  replacing = true
  try {
    finder.close()
    origin = tab.origin
    saved = tab.saved
    dirty = !!tab.draft
    hasDocument = true
    imageSources.clear()
    setMode(tab.mode)
    setPresentation({ ...presentation, readonly: tab.readonly })
    tab.restore()
    documentId++
    revision++
    services?.documentChanged()
  } finally { replacing = false }
  refresh()
}

async function switchTab(id: number) {
  displayTab(id)
  await checkpoint()
}

async function closeTab(id: number) {
  if (id !== activeTab && !inactiveTabs.get(id)?.draft) {
    inactiveTabs.delete(id)
    refresh()
    await checkpoint()
    return true
  }
  if (id !== activeTab) displayTab(id)
  if (id !== activeTab || !await canLeave()) return false
  const next = [...inactiveTabs.keys()].sort((a, b) => a - b).at(-1)
  if (next !== undefined) displayTab(next, false)
  else showDocument(null, undefined, false)
  await checkpoint()
  return true
}

function checkpoint() {
  window.clearTimeout(timer)
  timer = 0
  if (restoringTabs) return Promise.resolve()
  const cached = [...inactiveTabs.values()]
  const session: Session = { theme, animations, autoCheckUpdates, remoteImages, mode,
    recoveries: [...recoveries, ...cached.flatMap(tab => tab.draft ? [tab.draft] : [])],
    recent, workspace, presentation, services: serviceSettings, restoreTabs }
  const draft = currentDraft()
  if (draft) session.draft = draft
  if (restoreTabs) {
    session.tabs = cached.flatMap(tab => tab.origin ? [{ uri: tab.origin.uri, position: tab.position, mode: tab.mode }] : [])
    if (origin) session.tabs.push({ uri: origin.uri, position: editor.getPosition(), mode })
    session.activeUri = origin?.uri
  }
  const next = pending.then(() => invoke<void>('android_save_session', { session }))
  pending = next.catch(() => {})
  return next
}

function scheduleCheckpoint() {
  window.clearTimeout(timer)
  timer = window.setTimeout(() => { void checkpoint().catch(report) }, 800)
}

function operate(action: () => Promise<unknown>) {
  if (busy) return
  busy = true
  refresh()
  void action().catch(report).finally(() => {
    busy = false
    landingList.inert = false
    for (const button of fileActions) button.disabled = false
    syncBackNavigation()
    if (started && pendingExternalOpen) operate(drainLaunchDocuments)
  })
}

const read = (uri: string) => invoke<Document>('android_read', { uri })
const pick = (name?: string, mime?: string) => invoke<string | null>('android_pick', { name, mime })

function loadWorkspace(root: string, refresh = false) {
  if (!refresh && workspaceFiles?.root === root) return workspaceFiles.request
  const request = invoke<WorkspaceListing>('android_workspace', { uri: root })
  workspaceFiles = { root, request }
  void request.catch(() => { if (workspaceFiles?.request === request) workspaceFiles = undefined })
  return request
}

// 同一 SAF 文件可能同时由文件选择器和工作区返回，用文档 URI 部分去重。
const resourceKey = (uri: string) => uri.replace(/\/tree\/[^/]+(?=\/document\/)/, '')

async function workspaceResource(uri: string, url: string) {
  const path = localImage(url)
  if (!workspace || !path || path.startsWith('/')) return
  const { entries } = await loadWorkspace(workspace)
  const document = entries.find(file => resourceKey(file.uri) === resourceKey(uri))
  if (!document) return
  const parts = document.path.split('/').slice(0, -1)
  for (const part of path.split('/')) {
    if (part === '..') {
      if (!parts.length) return
      parts.pop()
    } else if (part && part !== '.') parts.push(part)
  }
  const relative = parts.join('/')
  return entries.find(file => file.path === relative)
}

function resolveMobileImage(url: string) {
  if (/^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/=]+$/i.test(url.trim())) return url
  if (/^https?:\/\//i.test(url)) return remoteImages ? url : ''
  const uri = origin?.uri
  if (!uri) return ''
  const cached = imageSources.get(url)
  if (cached) return cached
  const source = workspaceResource(uri, url)
    .then(file => file?.kind === 'image' ? invoke<string>('android_image', { uri: file.uri }) : '')
    .catch(() => '')
  imageSources.set(url, source)
  void source.then(value => { if (!value && imageSources.get(url) === source) imageSources.delete(url) })
  return source
}

async function followLink(url: string) {
  if (/^(https?:|mailto:)/i.test(url)) return invoke('visit_link', { url })
  if (url.startsWith('#')) { jumpToHeading(url.slice(1)); return }
  const uri = origin?.uri
  const [path, anchor] = url.split('#', 2)
  const file = uri && await workspaceResource(uri, path)
  if (!file) throw new Error('找不到链接文件，请先打开它所在的工作区')
  if (file.kind === 'image') { previewWorkspaceImage(file); return }
  if (await openUri(file.uri) && anchor) jumpToHeading(anchor)
}

function jumpToHeading(anchor: string) {
  let id = anchor
  try { id = decodeURIComponent(anchor) } catch { /* 保留原始锚点。 */ }
  const heading = editor.getOutline().find(item => item.id === id)
  if (heading) editor.select({ anchor: heading.from, head: heading.from })
}

async function canLeave() {
  if (!dirty || editor.getMarkdown() === saved) return true
  const answer = await choosePage('未保存的编辑', '离开当前文档前要保存吗？', [
    { label: '继续编辑', value: 'cancel' }, { label: '放弃更改', value: 'discard' }, { label: '保存', value: 'save', primary: true },
  ])
  if (answer === 'discard') return confirmDiscard()
  return answer === 'save' && await writeDocument(false) && !dirty
}

async function confirmDiscard() {
  return await choosePage('放弃未保存的编辑？', '当前文档中未保存的修改将被丢弃。', [
    { label: '继续编辑', value: 'cancel' }, { label: '确认放弃', value: 'discard' },
  ]) === 'discard'
}

async function openFile() {
  const uri = await pick()
  return uri ? openUri(uri) : false
}

async function openUri(uri: string, line?: number, loaded?: Document) {
  if (!origin || resourceKey(uri) !== resourceKey(origin.uri)) {
    const existing = [...inactiveTabs].find(([, tab]) => tab.origin && resourceKey(tab.origin.uri) === resourceKey(uri))
    if (existing) displayTab(existing[0])
    else {
      const value = loaded ?? await read(uri)
      captureTab()
      activeTab = ++nextTab
      showDocument(value)
    }
  }
  if (line) {
    const offset = lineOffset(editor.getMarkdown(), line)
    editor.select({ anchor: offset, head: offset })
  }
  await checkpoint()
  return true
}

function renderRecent(list: HTMLElement) {
  list.replaceChildren(...recent.map(item => {
    const button = el('button', { className: 'yy-mobile-row', type: 'button' },
      el('span', { className: 'yy-mobile-row-icon', html: icons.file }), el('span', { text: item.name }))
    button.addEventListener('click', () => operate(() => openRecent(item, list)))
    return button
  }))
  if (!recent.length) list.append(el('p', { className: 'yy-mobile-page-message', text: '暂无最近打开的文档' }))
}

function rememberOpened({ uri, name }: RecentFile) {
  if (recent[0]?.uri === uri && recent[0].name === name) return
  // 只记录成功打开、保存的文档。重开仍由 Android 检查原有的系统授权。
  recent = [{ uri, name }, ...recent.filter(item => item.uri !== uri)].slice(0, recentLimit)
  renderRecent(landingList)
}

async function openRecent(item: RecentFile, list: HTMLElement) {
  if (item.uri === origin?.uri) { pages.closeAll(); return }
  const value = await read(item.uri).catch(() => null)
  if (!list.isConnected) return
  if (value) {
    await openUri(item.uri, undefined, value)
    pages.closeAll()
    return
  }
  const answer = await choosePage('无法打开最近文件', `「${item.name}」可能已移动、删除或授权失效。`, [
    { label: '取消', value: 'cancel' }, { label: '移出记录', value: 'forget' }, { label: '选择文件', value: 'pick', primary: true },
  ])
  const reopened = answer === 'pick' && await openFile()
  if (answer === 'forget' || (reopened && origin?.uri !== item.uri)) {
    recent = recent.filter(entry => entry.uri !== item.uri)
    renderRecent(landingList)
    if (list !== landingList) renderRecent(list)
    await checkpoint()
  }
  if (reopened) pages.closeAll()
}

function showRecents() {
  const list = el('div', { className: 'yy-mobile-recent-list yy-mobile-file-list', attrs: { 'data-page-scroll': '' } })
  renderRecent(list)
  pages.push('最近打开', el('div', { className: 'yy-mobile-file-page' }, list,
    el('div', { className: 'yy-mobile-file-actions' }, launchButton('打开文件', icons.folderOpen, () => operate(async () => {
      if (await openFile()) pages.closeAll()
    })))))
}

async function newDocument() {
  if (hasDocument && !origin && !dirty) return
  captureTab()
  activeTab = ++nextTab
  showDocument(null)
  await checkpoint()
}

async function recoverDraft(draft: Draft) {
  const original = draft.origin ? await read(draft.origin.uri).catch(() => null) : null
  recoveries = recoveries.filter(item => item !== draft)
  const duplicate = draft.origin && [...inactiveTabs].find(([, tab]) => tab.origin && resourceKey(tab.origin.uri) === resourceKey(draft.origin!.uri))
  if (duplicate) displayTab(duplicate[0])
  if (draft.origin?.uri !== origin?.uri || !draft.origin) { captureTab(); activeTab = ++nextTab }
  else if (!await canLeave()) { recoveries.push(draft); return false }
  if (original?.text === draft.text) showDocument(original)
  else showDocument(original?.version === draft.origin?.version ? original : null, { ...draft, origin: original ? draft.origin : null })
  await checkpoint()
  return true
}

function showRecoveries() {
  if (!recoveries.length) {
    pages.push('恢复草稿', el('div', { className: 'yy-mobile-file-page' }, el('p', { className: 'yy-mobile-page-message', text: '暂无未保存草稿' })))
    return
  }
  const list = el('div', { className: 'yy-mobile-file-list', attrs: { 'data-page-scroll': '' } })
  const render = () => {
    list.replaceChildren(...recoveries.map(draft => {
      const label = draft.origin?.name ?? '未命名.md'
      const openBtn = actionRow({
        label, icon: icons.file,
        action: () => operate(async () => { if (await recoverDraft(draft)) pages.closeAll() }),
      })
      const removeBtn = el('button', { className: 'yy-btn yy-btn-sm yy-btn-ghost', type: 'button', text: '删除', attrs: { 'aria-label': '删除草稿 ' + label } })
      removeBtn.addEventListener('click', () => operate(async () => {
        recoveries = recoveries.filter(item => item !== draft)
        await checkpoint()
        refresh()
        if (!recoveries.length) pages.back()
        else render()
      }))
      return el('div', { className: 'yy-mobile-row-group', attrs: { style: 'display:flex;align-items:center;gap:8px;' } }, openBtn, removeBtn)
    }))
  }
  const clearAll = launchButton('清空全部草稿', icons.trash, () => operate(async () => {
    recoveries = []
    await checkpoint()
    refresh()
    pages.back()
  }))
  render()
  pages.push('恢复草稿', el('div', { className: 'yy-mobile-file-page' }, list, el('div', { className: 'yy-mobile-file-actions' }, clearAll)))
}

async function writeDocument(copy: boolean, forceOverwrite = false): Promise<boolean> {
  const existing = copy || !origin?.writable ? null : origin
  const name = origin?.name.replace(/\.[^.]+$/, '') ?? '未命名'
  const uri = existing?.uri ?? await pick(`${name}${copy ? '-副本' : ''}.md`)
  if (!uri) return false
  const relocates = origin && resourceKey(uri) !== resourceKey(origin.uri)
  const current = editor.getMarkdown()
  const request = revision
  const bom = origin?.bom ?? false
  if (relocates) editor.setPresentation({ ...presentation, readonly: true })
  try {
    const text = relocates && origin ? await prepareMobileCopy(origin.uri, uri, current) : current
    if (text === null) return false
    // 文件提供方写入失败时，应用私有目录仍有本次编辑稿。
    await checkpoint().catch(report)
    // 通过 SAF 新选定目标路径（另存副本或只读另存）或用户明确选择覆盖时允许覆写非空文件。
    const { text: savedText, ...metadata } = await invoke<Document>('android_write', {
      uri, text, bom, expected: existing?.version ?? null, overwrite: !existing || forceOverwrite, history: true,
    })
    if (resourceKey(metadata.uri) !== (origin && resourceKey(origin.uri))) imageSources.clear()
    origin = metadata
    rememberOpened(metadata)
    saved = savedText
    dirty = request !== revision
    if (!dirty && savedText !== current) {
      const selection = editor.getSelection()
      replacing = true
      try { editor.setMarkdown(savedText); editor.select(selection, false) }
      finally { replacing = false }
      revision++
    }
    refresh(dirty ? '已保存上一版，仍有新编辑' : '已保存')
    await checkpoint().catch(report)
    return true
  } catch (error) {
    if (!existing || (error as { kind?: string })?.kind !== 'conflict') throw error
    const answer = await choosePage('文件已被其他应用修改', '可以载入磁盘上的版本、另存为副本，或用当前内容覆盖磁盘文件。', [
      { label: '继续编辑', value: 'cancel' }, { label: '载入磁盘', value: 'reload' },
      { label: '覆盖磁盘', value: 'overwrite' }, { label: '另存副本', value: 'copy', primary: true },
    ])
    if (answer === 'copy') return writeDocument(true)
    if (answer === 'overwrite') return writeDocument(false, true)
    if (answer === 'reload' && await confirmDiscard()) {
      showDocument(await read(uri))
      await checkpoint()
    }
    return false
  } finally {
    if (relocates) editor.setPresentation(presentation)
  }
}

async function prepareMobileCopy(source: string, destination: string, text: string) {
  const links = relativeReferences(text)
  if (!links.length) return text
  const listing = workspace ? await loadWorkspace(workspace, true).catch(() => null) : null
  const target = listing?.entries.find(entry => resourceKey(entry.uri) === resourceKey(destination))
  const from = listing?.entries.find(entry => resourceKey(entry.uri) === resourceKey(source))
  const targetDir = target ? '/' + target.path.split('/').slice(0, -1).join('/') : undefined
  const count = links.filter(link => link.image).length
  const action = await choosePage('保留本地引用', `文档含 ${links.length} 个相对引用。${targetDir === undefined ? '新位置不在已授权的工作区内，无法重新计算本地文档链接。' : ''}`, [
    { value: 'cancel', label: '取消' },
    ...(targetDir !== undefined && from ? [{ value: 'keep', label: '继续使用原引用' }] : []),
    ...(count && from ? [{ value: 'embed', label: '嵌入图片到副本', primary: true }] : []),
    { value: 'as-is', label: '保持原文路径' },
  ])
  if (action === 'as-is') return text
  if (action !== 'keep' && action !== 'embed') return null
  const replacements = new Map<string, string | undefined>()
  let unresolved = 0
  for (const link of links) {
    const key = (link.image ? 'image:' : 'link:') + link.path
    if (!replacements.has(key)) {
      const file = await workspaceResource(source, assetPath(link.path))
      let replacement: string | undefined
      if (action === 'embed' && link.image && file?.kind === 'image') {
        const data = await invoke<string>('android_image', { uri: file.uri }).catch(() => '')
        if (data && safeUrl(data, true) && !link.fragment) replacement = data
      } else if (targetDir !== undefined && file) {
        replacement = assetPath(relativeResource(targetDir, '/' + file.path))
      }
      replacements.set(key, replacement)
    }
    if (!replacements.get(key)) unresolved++
  }
  if (unresolved && await choosePage('部分引用未能处理', `${unresolved} 个引用会保留原始路径，副本中的对应图片或链接可能无法打开。`, [
    { value: 'cancel', label: '取消' }, { value: 'save', label: '继续另存' },
  ]) !== 'save') return null
  return rewriteReferences(text, links, links.map(link => replacements.get((link.image ? 'image:' : 'link:') + link.path)))
}

function setRowChecked(button: HTMLButtonElement, checked: boolean) {
  button.setAttribute('aria-pressed', String(checked))
  button.querySelector('.yy-mobile-row-check')?.remove()
  if (checked) button.append(el('span', { className: 'yy-mobile-row-check', html: icons.check }))
}

function actionRow(row: PageRow) {
  const button = el('button', { className: 'yy-mobile-row', type: 'button' },
    ...(row.icon ? [el('span', { className: 'yy-mobile-row-icon', html: row.icon })] : []),
    el('span', { text: row.label }))
  button.disabled = !!row.disabled
  if (row.indent) button.style.paddingInlineStart = `${14 + row.indent * 14}px`
  if (row.checked !== undefined) setRowChecked(button, row.checked)
  button.addEventListener('click', () => row.action(button))
  return button
}

function choosePage(title: string, message: string, choices: { label: string; value: string; primary?: boolean }[]) {
  return new Promise<string>(resolve => {
    let answer = ''
    const actions = el('div', { className: 'yy-mobile-brief-actions' })
    for (const choice of choices) {
      const button = el('button', { type: 'button', text: choice.label, className: choice.primary ? 'yy-btn yy-btn-primary' : 'yy-btn' })
      button.addEventListener('click', () => {
        answer = choice.value
        pages.back()
      })
      actions.append(button)
    }
    pages.push(title, el('div', { className: 'yy-mobile-brief-page' }, el('p', { text: message }), actions), () => resolve(answer))
  })
}

function showListPage(label: string, rows: PageRow[]) {
  const list = el('div', { className: 'yy-mobile-file-list', attrs: { 'data-page-scroll': '' } }, ...rows.map(actionRow))
  pages.push(label, el('div', { className: 'yy-mobile-file-page' }, list))
}

function showTableActions(target: Element) {
  if (busy || pages.active || document.querySelector('dialog[open]')) return false
  const table = editor.tableAt(target)
  if (!table) return false
  const rows: PageRow[] = [{ label: '选中整张表格', action: () => { pages.back(); table.select() } }]
  for (const command of TABLE_COMMANDS) {
    if (!command) continue
    const { label, operation } = command
    if (operation === 'copy') {
      rows.push({ label, action: () => {
        pages.back()
        void copyTextToClipboard(table.markdown).then(ok => refresh(ok ? '已复制表格' : '复制失败，请重试'))
      } })
    } else {
      rows.push({ label, disabled: !table.canRun(operation), action: () => { pages.back(); table.run(operation) } })
    }
  }
  showListPage('表格操作', rows)
  return true
}

function showTabActions(id: number) {
  const run = (action: () => Promise<unknown>) => () => { pages.back(); operate(action) }
  showListPage('标签页操作', [
    { label: '切换到此文档', icon: icons.file, disabled: id === activeTab, action: run(() => switchTab(id)) },
    { label: '保存文档', icon: icons.save, action: run(async () => { displayTab(id); await writeDocument(false) }) },
    { label: '另存副本', icon: icons.copy, action: run(async () => { displayTab(id); await writeDocument(true) }) },
    { label: '关闭标签页', icon: icons.close, action: run(() => closeTab(id)) },
    { label: '关闭其他标签页', action: run(async () => {
      displayTab(id)
      for (const other of [...inactiveTabs.keys()]) {
        if (!await closeTab(other)) break
      }
    }) },
  ])
}

function showTargetActions(target: Element) {
  if (busy || pages.active || document.querySelector('dialog[open]')) return false
  if (target instanceof HTMLButtonElement && target.dataset.tabId) {
    showTabActions(Number(target.dataset.tabId))
    return true
  }
  if (target.matches('td, th')) return showTableActions(target)
  const context = editor.contextAt(target)
  if (!context) return false
  const { image, link, media } = context
  const rows: PageRow[] = []
  if (image) rows.push(
    { label: '复制图片', icon: icons.copy, action: () => { pages.back(); void copyImage(image.src, refresh) } },
    { label: '预览图片', icon: icons.image, action: () => { pages.back(); previewImage(image.name, async () => image.src) } },
  )
  if (link) rows.push(
    { label: '打开链接', action: () => { pages.back(); link.open() } },
    { label: '复制链接地址', icon: icons.copy, action: () => {
      pages.back()
      void copyTextToClipboard(link.url).then(ok => refresh(ok ? '已复制链接地址' : '复制失败，请重试'))
    } },
  )
  if (media) rows.push({ label: media.image ? '选中图片原文' : '选中链接原文', action: () => { pages.back(); media.select() } })
  if (target.closest('.live-table-preview')) rows.push({ label: '表格操作', action: () => { pages.back(); showTableActions(target) } })
  if (!rows.length) return false
  showListPage(image ? '图片操作' : '链接操作', rows)
  return true
}

function bindLongPress() {
  let gesture: { id: number; x: number; y: number; timer: number } | undefined
  let swallowClick = false
  const actionTarget = (target: EventTarget | null) => target instanceof Element && !target.closest('.live-cell-editor')
    ? target.closest('.yy-document-tab-open, #write img[src], #write a[href], .live-table-preview :is(td, th)') : null
  const cancel = () => { window.clearTimeout(gesture?.timer); gesture = undefined }

  editorScreen.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch' || !event.isPrimary) { cancel(); return }
    const target = actionTarget(event.target)
    if (!target) return
    cancel()
    const timer = window.setTimeout(() => { swallowClick = target.isConnected && showTargetActions(target) }, 450)
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, timer }
  })
  editorScreen.addEventListener('pointermove', event => {
    // 滚动或拖动应取消长按。保持默认触控行为，让系统接管滚动。
    if (gesture?.id === event.pointerId && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 10) cancel()
  })
  for (const type of ['pointerup', 'pointercancel'] as const) {
    document.addEventListener(type, event => { if (gesture?.id === event.pointerId) cancel() }, true)
  }
  editorScreen.addEventListener('contextmenu', event => {
    const target = actionTarget(event.target)
    if (!target) return
    event.preventDefault()
    if (!gesture && !swallowClick) swallowClick = showTargetActions(target)
  })
  // 长按松手时浏览器可能补发 click。只拦截本次手势，下一次触碰照常执行。
  document.addEventListener('pointerdown', () => { swallowClick = false }, true)
  document.addEventListener('click', event => {
    if (!swallowClick || event.detail === 0) return
    swallowClick = false
    event.preventDefault()
    event.stopPropagation()
  }, true)
}

function showOutline() {
  const entries = editor.getOutline()
  if (!entries.length) { refresh('大纲为空'); return }
  showListPage('文档大纲', entries.map(entry => ({ label: entry.title, icon: icons.outline, indent: Math.max(0, entry.level - 1), action: () => {
    pages.back()
    editor.select({ anchor: entry.from, head: entry.from })
  } })))
}

const formats: ReadonlyArray<readonly [EditorFormat, string]> = [
  ['paragraph', '普通段落'], ['heading-1', '一级标题'], ['heading-2', '二级标题'], ['heading-3', '三级标题'],
  ['heading-4', '四级标题'], ['heading-5', '五级标题'], ['heading-6', '六级标题'],
  ['bold', '加粗'], ['italic', '斜体'], ['underline', '下划线'], ['strike', '删除线'],
  ['highlight', '高亮'], ['subscript', '下标'], ['superscript', '上标'], ['quote', '引用'],
  ['bullet-list', '无序列表'], ['ordered-list', '有序列表'],
  ['task', '任务列表'], ['table', '表格'], ['inline-code', '行内代码'], ['code-block', '代码块'],
  ['link', '链接'], ['image', '图片链接'], ['math', '公式'], ['mermaid', 'Mermaid 图表'],
  ['toc', '目录'], ['footnote', '脚注'], ['rule', '分隔线'], ['clear', '清除格式'],
]

function setPresentation(value: Presentation) {
  presentation = value
  editor.setPresentation(value)
}

function showPresentation() {
  showListPage('阅读与编辑', [
    ...([['focus', '专注'], ['typewriter', '打字机'], ['spellcheck', '拼写检查'], ['readonly', '只读']] as const)
      .map(([key, label]) => ({ label, checked: !!presentation[key], action: (button: HTMLButtonElement) => {
        setPresentation({ ...presentation, [key]: !presentation[key] })
        setRowChecked(button, !!presentation[key])
        scheduleCheckpoint()
      } })),
    { label: '加载远程图片', checked: remoteImages, action: (button: HTMLButtonElement) => {
      remoteImages = !remoteImages
      imageSources.clear()
      setRowChecked(button, remoteImages)
      if (mode === 'live') {
        editor.setMode('source')
        editor.setMode('live')
      }
      scheduleCheckpoint()
    } },
  ])
}

async function exportDocument(format: 'html' | 'plain-html' | 'pdf') {
  refresh('正在准备 ' + format.toUpperCase())
  const { exportHtml } = await import('./export')
  const name = origin?.name.replace(/\.[^.]+$/, '') ?? '未命名'
  const html = await exportHtml(
    editor.getMarkdown(), name, { resolveImage: resolveMobileImage },
    builtinThemes.find(item => item.id === theme), format === 'plain-html', appearance.get(),
  )
  if (format === 'pdf') {
    await invoke('android_print', { name, html })
    refresh('已打开系统打印预览')
  }
  else {
    const uri = await pick(name + '.html', 'text/html')
    if (!uri) { refresh(); return }
    await invoke('android_write', { uri, text: html, bom: false, expected: null, overwrite: true })
    refresh(format === 'plain-html' ? '已导出无样式 HTML' : '已导出 HTML')
  }
}

const mobileUpdatePreferences: UpdatePreferences = {
  enabled: () => autoCheckUpdates,
  async save(enabled) {
    const prior = autoCheckUpdates
    autoCheckUpdates = enabled
    try { await checkpoint() }
    catch (error) { autoCheckUpdates = prior; throw error }
  },
}
const findMobileUpdate = (source: UpdateSource) => checkPublishedPackage({ source, beforeInstall: checkpoint })

let updatePageOpen = false
let aboutPageOpen = false

function showMobileUpdate() {
  if (updatePageOpen) return
  updatePageOpen = true
  showUpdate(findMobileUpdate, {
    open(label, contents, dispose) {
      pages.push(label, contents, () => {
        updatePageOpen = false
        dispose?.()
      })
    },
  }, mobileUpdatePreferences)
}

function showMobileAbout() {
  if (aboutPageOpen) return
  aboutPageOpen = true
  showAbout({
    open(label, contents, dispose) {
      pages.push(label, contents, () => {
        aboutPageOpen = false
        dispose?.()
      })
    },
  })
}

async function openService(page: MobileServicePage) {
  if (!services) {
    const parent = pages.active
    const { createMobileServices } = await import('./mobile-services')
    if (pages.active !== parent) return
    services = createMobileServices({ editor, pages, settings: serviceSettings, persist: checkpoint, notify: refresh, read, pick,
      state: () => ({ id: documentId, revision, title: origin?.name ?? '未命名.md', uri: origin?.uri ?? null,
        open: hasDocument, readonly: !!presentation.readonly }),
    })
  }
  await services.open(page)
}

function previewWorkspaceImage(file: WorkspaceFile) {
  previewImage(file.name, () => invoke('android_image', { uri: file.uri }))
}

function previewImage(name: string, load: () => Promise<string>) {
  const { frame, detail, image } = createImagePreview(name, load)
  const copy = launchButton('复制图片', icons.copy, () => {
    void copyImage(image.currentSrc || image.src, message => { detail.textContent = message })
  })
  copy.disabled = true
  image.addEventListener('load', () => { copy.disabled = false })
  image.addEventListener('contextmenu', event => {
    event.preventDefault()
    showListPage('图片操作', [{ label: '复制图片', icon: icons.copy, action: () => { pages.back(); copy.click() } }])
  })
  pages.push('图片预览', el('div', { className: 'yy-mobile-brief-page yy-mobile-image-preview' },
    el('strong', { text: name }), frame, detail, copy))
}

async function showWorkspace(reselect = false) {
  const parent = pages.active
  const root = !workspace || reselect ? await invoke<string | null>('android_pick_workspace') : workspace
  if (!root || pages.active !== parent) return
  const listing = await loadWorkspace(root, true)
  const { entries } = listing
  if (pages.active !== parent) return
  workspace = root
  scheduleCheckpoint()
  const search = el('input', { className: 'yy-mobile-search', type: 'search', attrs: { 'aria-label': '筛选或检索工作区', placeholder: '文件名或正文' } })
  const searchText = el('button', { className: 'yy-mobile-row', type: 'button', text: '全文检索' })
  const results = el('div', { className: 'yy-mobile-workspace-rows yy-mobile-file-list', attrs: { 'data-page-scroll': '' } })
  const notice = el('p', { className: 'yy-mobile-workspace-notice', attrs: { role: 'status' } })
  const content = el('div', { className: 'yy-mobile-workspace yy-mobile-file-page' },
    el('div', { className: 'yy-mobile-workspace-tools' }, search, searchText), notice, results,
    el('div', { className: 'yy-mobile-file-actions' }, launchButton('更换文件夹', icons.folderOpen, () => operate(() => showWorkspace(true)))))
  const row = (file: WorkspaceFile, preview?: string, line?: number) => {
    const label = preview ? `${file.path} · ${preview}` : file.path
    const button = el('button', { className: 'yy-mobile-row', type: 'button' }, el('span', { text: label }))
    if (file.kind === 'image') {
      button.prepend(el('span', { className: 'yy-mobile-row-icon', html: icons.image }))
      button.addEventListener('click', () => previewWorkspaceImage(file))
    } else button.addEventListener('click', () => operate(async () => {
      if (await openUri(file.uri, line) && content.isConnected) pages.closeAll()
    }))
    return button
  }
  let searching = false
  const coverage = [listing.truncated ? '部分目录未列出，请选择更小的工作区' : '',
    listing.unreadable ? `${listing.unreadable} 个目录无法读取` : ''].filter(Boolean)
  function filter() {
    if (searching) return
    const term = search.value.trim().toLocaleLowerCase()
    const matches = entries.filter(file => file.path.toLocaleLowerCase().includes(term))
    results.replaceChildren(...matches.map(file => row(file)))
    notice.textContent = [matches.length ? `${matches.length} 个文件` : '已列出的文件中没有匹配', ...coverage].join('，')
  }
  function runSearch() {
    const term = search.value.trim().toLocaleLowerCase()
    if (!term || searching) return
    searching = true
    search.disabled = searchText.disabled = true
    notice.textContent = '正在检索工作区'
    results.replaceChildren()
    void (async () => {
      let matches = 0
      let skipped = 0
      let truncated = false
      for (const file of entries) {
        if (!content.isConnected) return
        if (file.kind === 'image') continue
        const value = await read(file.uri).catch(() => null)
        if (!value) { skipped++; continue }
        const lines = value.text.split(/\r\n|[\r\n]/)
        const index = lines.findIndex(line => line.toLocaleLowerCase().includes(term))
        if (index >= 0) {
          if (matches === 100) { truncated = true; break }
          results.append(row(file, lines[index].trim().slice(0, 80), index + 1))
          matches++
        }
      }
      notice.textContent = [truncated ? `仅显示前 ${matches} 个匹配文档` : `${matches} 个匹配文档`,
        skipped ? `${skipped} 个文档无法读取` : '', ...coverage].filter(Boolean).join('，')
    })().catch(report).finally(() => { searching = search.disabled = searchText.disabled = false })
  }
  search.addEventListener('input', filter)
  search.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) runSearch() })
  searchText.addEventListener('click', runSearch)
  filter()
  if (reselect) pages.replace('工作区', content)
  else pages.push('工作区', content)
}

function showThemes() {
  showListPage('文档主题', [{ id: 'default', name: '跟随系统' }, ...builtinThemes].map(item => ({
    label: item.name, checked: item.id === theme,
    action: () => {
      setTheme(item.id)
      scheduleCheckpoint()
      pages.back()
    },
  })))
}

function showActions() {
  const returnToEditor = (action: () => Promise<unknown>) => () => {
    pages.closeAll()
    operate(action)
  }
  showListPage('文档操作', [
    { label: '新建文档', icon: icons.filePlus, action: returnToEditor(newDocument) },
    { label: '最近打开', icon: icons.history, action: showRecents },
    { label: '工作区', icon: icons.folder, action: () => operate(showWorkspace) },
    { label: '启动时恢复工作区和标签页', icon: icons.folder, checked: restoreTabs, action: button => {
      restoreTabs = !restoreTabs
      setRowChecked(button, restoreTabs)
      scheduleCheckpoint()
    } },
    ...(hasDocument ? [
      { label: '另存副本', icon: icons.copy, action: returnToEditor(() => writeDocument(true)) },
      ...(origin ? [{ label: '文档历史', icon: icons.history, action: () => operate(showHistory) }] : []),
      { label: 'Markdown 格式', icon: icons.edit, action: () => showListPage('Markdown 格式', formats.map(([format, label]) => ({
        label, action: () => { pages.closeAll(); editor.format(format); editor.focus() },
      }))) },
      { label: '阅读与编辑', icon: icons.settings, action: showPresentation },
      { label: '字数统计', icon: icons.outline, action: () => {
        const stats = count(editor.getMarkdown())
        pages.push('字数统计', el('dl', { className: 'yy-mobile-brief-page yy-mobile-stats' },
          el('dt', { text: '词数' }), el('dd', { text: String(stats.words) }),
          el('dt', { text: '字符数' }), el('dd', { text: String(stats.characters) })))
      } },
      { label: '导出与打印', icon: icons.save, action: () => showListPage('导出与打印', [
        { label: '导出 HTML', action: returnToEditor(() => exportDocument('html')) },
        { label: '导出无样式 HTML', action: returnToEditor(() => exportDocument('plain-html')) },
        { label: '打印或保存 PDF', action: returnToEditor(() => exportDocument('pdf')) },
      ]) },
    ] : []),
    ...(recoveries.length ? [{ label: '恢复草稿', icon: icons.undo, action: showRecoveries }] : []),
    { label: 'AI 写作', icon: icons.sparkles, action: () => operate(() => openService('ai')) },
    { label: 'MCP 工具', icon: icons.plug, action: () => operate(() => openService('mcp')) },
    { label: '插件市场', icon: icons.settings, action: () => operate(() => openService('plugins')) },
    { label: '界面动画', icon: icons.settings, checked: animations, action: button => {
      setAnimations(!animations)
      setRowChecked(button, animations)
      scheduleCheckpoint()
    } },
    { label: '检查更新', icon: icons.refresh, action: showMobileUpdate },
    { label: '关于', icon: icons.info, action: showMobileAbout },
  ])
}

async function showHistory() {
  if (!origin) return
  if (presentation.readonly) throw new Error('请先关闭只读模式')
  const { uri, name } = origin
  const before = editor.getMarkdown()
  const id = documentId
  const replacement = await browseHistory(uri, name, before, pages)
  if (replacement === undefined || id !== documentId || before !== editor.getMarkdown()) return
  await keepCurrentVersion(uri, before)
  if (id !== documentId || before !== editor.getMarkdown()) return
  pages.closeAll()
  editor.replace(0, before.length, replacement)
  await checkpoint()
  refresh('已恢复历史版本，恢复前的正文已存入文档历史')
}

async function drainLaunchDocuments() {
  for (;;) {
    pendingExternalOpen = false
    const doc = await invoke<Document | null>('android_launch_document').catch(() => null)
    if (!doc) {
      if (pendingExternalOpen) continue
      break
    }
    await openUri(doc.uri, undefined, doc)
    pages.closeAll()
  }
}

async function start() {
  // 预热净化器并与会话、外部直开文档并行拉取，缩短冷启动直开文件的首屏等待。
  warmRenderer()
  const [session, launchDoc] = await Promise.all([
    invoke<Session | null>('android_load_session').catch(() => null),
    invoke<Document | null>('android_launch_document').catch(() => null),
  ])
  setTheme(session?.theme ?? 'default')
  setAnimations(session?.animations !== false)
  autoCheckUpdates = session?.autoCheckUpdates === true
  remoteImages = session?.remoteImages === true
  setMode(session?.mode === 'source' ? 'source' : 'live')
  if (session?.presentation) setPresentation(session.presentation)
  workspace = session?.workspace
  restoreTabs = session?.restoreTabs === true
  serviceSettings = session?.services ?? {}
  if (Array.isArray(session?.recent)) {
    const seen = new Set<string>()
    recent = session.recent.filter(item => {
      if (typeof item?.uri !== 'string' || !item.uri.startsWith('content://') || typeof item.name !== 'string' || !item.name || seen.has(item.uri)) return false
      seen.add(item.uri)
      return true
    }).slice(0, recentLimit)
  }
  renderRecent(landingList)
  // 同一文件的历次恢复状态只留最新草稿，未关闭的编辑不受最近文件数量限制。
  const rawRecoveries = [...(session?.recoveries ?? []), ...(session?.draft ? [session.draft] : [])]
  const seenDrafts = new Set<string>()
  recoveries = rawRecoveries.reverse().filter(item => {
    const key = item.origin ? resourceKey(item.origin.uri) : `untitled:${item.text}`
    if (seenDrafts.has(key)) return false
    seenDrafts.add(key)
    return true
  }).reverse()
  const directTab = launchDoc ? activeTab : undefined
  if (launchDoc) {
    // 直开文件优先上屏，不等待旧会话标签恢复完成。
    restoringTabs = restoreTabs && Array.isArray(session?.tabs)
    showDocument(launchDoc)
  }
  if (restoreTabs && Array.isArray(session?.tabs)) {
    restoringTabs = true
    let missing = 0
    try {
      for (const tab of session.tabs) {
        if (launchDoc && resourceKey(tab.uri) === resourceKey(launchDoc.uri)) continue
        const draft = recoveries.find(item => item.origin && resourceKey(item.origin.uri) === resourceKey(tab.uri))
        try {
          if (draft) {
            if (!await recoverDraft(draft)) continue
          } else await openUri(tab.uri)
          setMode(tab.mode)
          editor.restorePosition(tab.position)
        } catch { missing++ }
      }
      if (directTab !== undefined) {
        if (activeTab !== directTab && inactiveTabs.has(directTab)) displayTab(directTab)
      } else {
        const active = [...inactiveTabs].find(([, tab]) => tab.origin?.uri === session.activeUri)
        if (active) displayTab(active[0])
      }
    } finally { restoringTabs = false }
    await checkpoint()
    if (missing) {
      refresh(`有 ${missing} 个文件无法恢复，请重新打开`)
    } else {
      refresh()
    }
  } else {
    if (launchDoc) await checkpoint()
    refresh()
  }
  started = true
  if (pendingExternalOpen) await drainLaunchDocuments()
  void showAutomaticUpdate(findMobileUpdate, mobileUpdatePreferences, {
    open: (title, contents) => { if (!pages.active) pages.push(title, contents) },
  })
}

setMode('live')
setAnimations(false)
operate(start)
reducedMotion.addEventListener('change', () => {
  if (!motion.enabled()) motion.reset()
  syncBackNavigation()
})
window.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.key !== 'Escape' || document.querySelector('dialog[open]')) return
  if (event.target instanceof Element && event.target.closest('[role="combobox"][aria-expanded="true"]')) return
  if (pages.back()) event.preventDefault()
})
function previewBack() {
  if (document.querySelector('dialog[open]')) return null
  if (pages.active) return pages.previewBack()
  if (finder.visible) return { element: finder.element, restore() {} }
  // 有未保存的编辑时，提交后先询问。手势不预览丢弃后的首页。
  if (!hasDocument || dirty || busy) return null
  homeScreen.inert = true
  homeScreen.hidden = false
  return {
    element: editorScreen,
    restore() {
      homeScreen.hidden = hasDocument
      homeScreen.inert = false
    },
  }
}

window.addEventListener('inkletter:android-back-gesture', event => {
  const gesture = (event as CustomEvent<BackGesture>).detail
  if (gesture.phase === 'start') motion.startBack(previewBack, gesture.edge)
  else if (gesture.phase === 'progress') motion.progressBack(gesture.progress)
  else if (gesture.phase === 'cancel') motion.cancelBack()
})

function backAction(): (() => void) | null {
  const modal = Array.from(document.querySelectorAll<HTMLDialogElement>('dialog[open]')).at(-1)
  if (modal) return () => { if (modal.open) cancelDialog(modal) }
  const page = pages.active
  if (page) return () => { if (pages.active === page) pages.back() }
  if (finder.visible) return () => { if (!pages.active) finder.close() }
  if (!hasDocument) return null
  if (busy) return () => {}
  const id = documentId
  return () => {
    if (pages.active || id !== documentId) return
    operate(() => closeTab(activeTab))
  }
}

window.addEventListener('inkletter:android-back', event => {
  const action = backAction()
  if (!action) return
  event.preventDefault()
  motion.commitBack(action)
})
window.addEventListener('inkletter:android-open', () => {
  pendingExternalOpen = true
  if (started) operate(drainLaunchDocuments)
})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') return
  motion.reset()
  if (dirty || timer) void checkpoint().catch(report)
})
