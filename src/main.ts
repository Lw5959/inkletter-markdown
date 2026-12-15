import { getCurrentWindow } from '@tauri-apps/api/window'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { dirname, join, resolve as resolvePath } from '@tauri-apps/api/path'
import type { DocumentPosition, Editor, EditorHistory, EditorMode, ExportFormat, ImageMode, MarketPlugin, OutlineEntry, PluginCatalog, PluginInfo, ShellAction, ShellState, Theme, TitlebarMaterial, TitlebarView, WorkspaceEntry } from './contracts'
import { createEditor, renderMarkdown, warmRenderer } from './editor'
import { mountShell } from './ui'
import { copyTextToClipboard } from './ui/helpers'
import { detectMac } from './ui/shortcuts'
import { ask, Channel, invoke, native, open, reason, save } from './native'
import type { FileSnapshot, LocalMcp, Preferences, Recovery, SessionDocument } from './native'
import { choose, readSetting, reviewChanges } from './dialogs'
import { find, interval, lineOffset } from './document-tools'
import { browseHistory, keepCurrentVersion } from './document-history'
import { exportHtml, formatExtensions, print, visual } from './export'
import { assetPath, imageLinks, insertImages, localImage, planImageCollection, relativeReferences, relativeResource, resolveImage, rewriteReferences } from './images'
import type { Relocated } from './images'
import { importTheme } from './themes'
import { builtinThemes } from './builtin-themes'
import { readTyporaProfiles, typoraThemeKey } from './typora'
import { listAiModels, Writing } from './ai'
import { clipboardImages, readAttachments } from './ai-attachments'
import { normalizePrompts } from './ai-prompts'
import { mergeSkills, parseSkill } from './ai-skills'
import { Protocol } from './mcp'
import { bind, chooseHunks, relocate, suggestion } from './suggestions'
import { checkPublishedPackage, type ReleaseInfo } from './release-updates'
import { showAutomaticUpdate, showUpdate, type UpdatePreferences, type UpdateProgress, type UpdateSource } from './ui/update-dialog'
import { showAbout } from './ui/about-dialog'
import { officialPluginMarket, resolvePluginMarketSource } from './plugin-market-source'

const markdownFilter = { name: 'Markdown', extensions: ['md', 'markdown', 'mdown', 'mkd', 'mkdn', 'mdwn', 'mdtxt', 'mdtext', 'text', 'txt', 'rmd', 'qmd', 'mdx'] }
const imageFilter = { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'tiff', 'heic', 'ico'] }
const defaults: Preferences = {
  autosave: true, autoCheckUpdates: false, animations: true, theme: 'default', typoraThemes: {}, workspace: null, mcp: [],
  hidden: false, allFiles: false, fileGlob: '', zoom: 1, remoteImages: false, uploadEndpoint: '', recent: [],
  aiPrompts: {},
  aiSkills: [],
  aiAgentApprovalMode: 'auto',
  titlebarMaterial: 'liquid',
  pluginMarketSource: '',
  uploadService: 'multipart', autosaveDelay: 1_100, spellcheck: true,
  findOptions: { matchCase: false, wholeWord: false },
}

let settings: Preferences = { ...defaults }
let savedPreferences: Preferences = { ...defaults }
let file: FileSnapshot | null = null
let recoveryBase: Recovery | null = null
let documentId = 0
let revision = 0
let cachedRevision = -1
let cachedText = ''
let themes: Theme[] = [...builtinThemes]
let typoraThemePaths: string[] = []
let lastExport: ExportFormat | null = null
let exporting = false
let diskConflict: string | null | undefined
let saving: Promise<boolean> | null = null
let switching = false
let opening = false
let detaching = false
let drainingWindowRequest: Promise<void> | undefined
let pendingWindowRequest = false
type WindowOpenRequest = { path: string; line?: number; anchor?: string; file?: FileSnapshot }
let importingThemes = false
let themeSelection = 0
let loaded = false
let checkpointTimer = 0
let autoSaveTimer = 0
let statsTimer = 0
let statsTask = 0
let workspaceSearch = 0
let recoveryQueue = Promise.resolve()
let preferenceQueue = Promise.resolve()
let windowStateQueue = Promise.resolve()
let checking = false
let exits = false
let confirmingClose = false
let outlineKey = ''
let outline: OutlineEntry[] = []
let plugins: PluginInfo[] = []
let runningPluginTools = false
let statsDoc = -1
let statsBusy = false
let statsPending = false
let stagedImageMoves = new Set<string>()
const images = new Map<string, Promise<string>>()
type DesktopTab = {
  path: string | null; title: string; file: FileSnapshot | null; recovery: Recovery | null
  draft: Recovery | null; position: DocumentPosition; mode: EditorMode; readonly: boolean
  conflict: typeof diskConflict; moves: Set<string>; buffer: ReturnType<Editor['captureBuffer']>
}
type DetachedTab = Omit<DesktopTab, 'moves' | 'buffer'> & { moves: string[]; history?: EditorHistory }
const inactiveTabs = new Map<number, DesktopTab>()
let activeTab = 1
let nextTab = 1
let restoringSession = false
const state: ShellState = {
  title: '未命名.md', path: null, dirty: false, mode: 'live', detail: '',
  words: 0, characters: 0, line: 1, column: 1, workspace: null, autosave: defaults.autosave,
  animations: false,
  presentation: { focus: false, typewriter: false, spellcheck: true },
}
const macTitlebar = detectMac()
const shell = mountShell(document.querySelector<HTMLElement>('#app')!, {
  dispatch: act,
  getEditor: () => editor,
  loadWorkspaceImage: (root, path) => invoke('workspace_image', { root, path }),
  loadRecentFiles: async () => (await native.preferences())?.recent ?? settings.recent,
  listAiModels,
  pluginMarket: {
    official: officialPluginMarket,
    source: pluginMarketSource,
    bundled: () => invoke<PluginCatalog>('plugin_market_list', { source: null, refresh: false }),
    load: loadPluginMarket,
    install: installMarketPlugin,
  },
  macTitlebar,
  onWindowAppearance: appearance => {
    void getCurrentWindow().setTheme(appearance).catch(error => console.error('窗口外观切换失败', error))
  },
  onWindowBackground: color => {
    void getCurrentWindow().setBackgroundColor(color).catch(error => console.error('窗口背景色切换失败', error))
  },
})
// 桌面端启动默认收起左侧栏、不自动带出上次打开的文件夹，避免空白窗口闪现或残留旧目录。
shell.setLeftOpen(false)
const writing = new Writing(view => shell.setAI(view))
const protocol = new Protocol(view => shell.setMcp(view))
const stats = new Worker(new URL('./stats.worker.ts', import.meta.url), { type: 'module' })
const editor: Editor = createEditor(shell.editorHost, {
  onChange,
  onSelectionChange: () => {
    if (!statsTimer && !switching) statsTimer = window.setTimeout(updateCounters, 280)
    if (!switching && settings.restoreSession && !state.dirty) scheduleCheckpoint()
  },
  onAssetPaste: async file => { await act({ type: 'image-import', files: [file] }) },
  resolveImage: renderedImage,
  onOpenLink: url => { void visit(url).catch(error => update(reason(error))) },
})
shell.editorHost.closest('.yy-paper')?.addEventListener('scroll', () => {
  if (!switching && settings.restoreSession && !state.dirty) scheduleCheckpoint()
}, { passive: true })
editor.setPresentation(state.presentation)
shell.setState(state)
editor.focus()

stats.onmessage = ({ data }: MessageEvent<{ task: number; doc: number; words: number; characters: number; line: number; column: number; outline?: OutlineEntry[] }>) => {
  if (data.outline) {
    statsBusy = false
    if (data.doc === revision) {
      outline = data.outline
      const key = JSON.stringify(outline)
      if (key !== outlineKey) { outlineKey = key; shell.setOutline(outline) }
    }
    if (statsPending && !statsTimer) updateCounters()
    return
  }
  if (data.task !== statsTask || data.doc !== revision) return
  state.words = data.words
  state.characters = data.characters
  state.line = data.line
  state.column = data.column
  shell.setState(state)
}
// 统计 Worker 异常时立即释放锁，避免后续字数和大纲永久冻结。
stats.onerror = stats.onmessageerror = () => {
  statsBusy = false
}


function update(detail?: string) {
  state.restoreSession = settings.restoreSession
  state.activeDocumentTab = activeTab
  state.documentTabs = state.path || state.dirty || inactiveTabs.size
    ? [{ id: activeTab, title: state.title, path: state.path, dirty: state.dirty },
      ...[...inactiveTabs].map(([id, tab]) => ({ id, title: tab.title, path: tab.path, dirty: !!tab.draft }))].sort((a, b) => a.id - b.id)
    : []
  if (detail !== undefined) state.detail = detail
  shell.setState(state)
}

function text() {
  if (cachedRevision !== revision) {
    cachedText = editor.getMarkdown()
    cachedRevision = revision
  }
  return cachedText
}

function onChange() {
  if (switching) return
  revision++
  if (!state.dirty) {
    state.dirty = true
    void syncWindow()
    update('未保存')
  }
  scheduleCheckpoint()
  scheduleAutosave()
  // 连续录入时优先呈现按键结果，短暂停下再把整份文档交给统计线程。
  window.clearTimeout(statsTimer)
  statsTimer = window.setTimeout(updateCounters, 280)
}

function scheduleCheckpoint() {
  window.clearTimeout(checkpointTimer)
  checkpointTimer = window.setTimeout(() => { void checkpoint() }, 380)
}

function updateCounters() {
  statsTimer = 0
  if (switching) return
  if (statsBusy) { statsPending = true; return }
  statsPending = false
  const next = statsDoc !== revision
  statsBusy = next
  statsDoc = revision
  stats.postMessage({ task: ++statsTask, doc: revision, text: next ? text() : undefined, offset: editor.getSelection().head })
}

function scheduleAutosave() {
  window.clearTimeout(autoSaveTimer)
  if (state.autosave && state.path && state.dirty && diskConflict === undefined) {
    autoSaveTimer = window.setTimeout(() => {
      if (!switching && diskConflict === undefined && state.dirty) {
        void saveFile(false, true).catch(error => update('自动保存失败：' + reason(error)))
      }
    }, settings.autosaveDelay)
  }
}

function currentDraft(): Recovery | null {
  if (!state.dirty) return null
  return { path: state.path, text: text(), title: state.title, bom: file?.bom ?? recoveryBase?.bom ?? false,
    baseVersion: file?.version ?? recoveryBase?.baseVersion ?? null, mode: state.mode, ...editor.getPosition() }
}

async function writeSession() {
  if (restoringSession || !settings.restoreSession || getCurrentWebviewWindow().label !== 'main') return
  const savedTabs: SessionDocument[] = []
  for (const tab of inactiveTabs.values()) {
    if (tab.path) savedTabs.push({ path: tab.path, position: tab.position, mode: tab.mode })
  }
  if (state.path) savedTabs.push({ path: state.path, position: editor.getPosition(), mode: state.mode })
  settings.desktopSession = { workspace: state.workspace, tabs: savedTabs, active: state.path }
  await persist()
}

function checkpoint() {
  window.clearTimeout(checkpointTimer)
  if (restoringSession) return Promise.resolve()
  const current = text()
  const saved = file?.text ?? ''
  const dirty = state.dirty && (current !== saved || !!recoveryBase)
  if (state.dirty !== dirty) {
    state.dirty = dirty
    void syncWindow()
    update('已恢复到保存版本')
  }
  const drafts = [currentDraft(), ...[...inactiveTabs.values()].map(tab => tab.draft)].filter(draft => draft !== null)
  const [first, ...others] = drafts
  const draft = first ? { ...first, others } : null
  recoveryQueue = recoveryQueue.catch(() => {}).then(() => native.checkpoint(draft))
    .then(writeSession)
  return recoveryQueue.catch(error => update('恢复草稿写入失败：' + reason(error)))
}

function persist() {
  const snapshot = structuredClone(settings)
  preferenceQueue = preferenceQueue.catch(() => {}).then(async () => {
    const changed = Object.fromEntries(Object.entries(snapshot).filter(([key, value]) =>
      key !== 'recent' && JSON.stringify(value) !== JSON.stringify(savedPreferences[key as keyof Preferences])))
    if (Object.keys(changed).length) await native.persist(changed)
    savedPreferences = snapshot
  })
  return preferenceQueue
}

function syncWindow() {
  const { path } = state
  const tabs = [...inactiveTabs.values()]
  const dirty = state.dirty || tabs.some(tab => !!tab.draft)
  windowStateQueue = windowStateQueue.catch(() => {}).then(() => invoke<void>('document_window_state', {
    path, dirty, tabs: tabs.flatMap(tab => tab.path ? [tab.path] : []),
  }))
  return windowStateQueue.catch(error => update(reason(error)))
}

function setDocument(value: FileSnapshot | null, draft: Recovery | null = null, tab?: DesktopTab | DetachedTab) {
  switching = true
  window.clearTimeout(checkpointTimer)
  window.clearTimeout(autoSaveTimer)
  window.clearTimeout(statsTimer)
  documentId++
  revision++
  file = value
  outline = []
  outlineKey = ''
  shell.setOutline([])
  recoveryBase = draft
  diskConflict = tab ? tab.conflict : draft?.path && (value?.version ?? null) !== draft.baseVersion ? value?.version ?? null : undefined
  stagedImageMoves = new Set(tab?.moves)
  state.path = tab ? tab.path : draft?.path ?? value?.path ?? null
  state.title = tab?.title ?? draft?.title ?? value?.name ?? '未命名.md'
  state.dirty = tab ? !!tab.draft : !!draft
  state.presentation.readonly = tab?.readonly ?? false
  editor.setPresentation(state.presentation)
  state.mode = tab?.mode ?? draft?.mode ?? state.mode
  images.clear()
  editor.setMode(state.mode)
  if (tab && 'buffer' in tab) tab.buffer.restore()
  else if (tab) {
    editor.setMarkdown(tab.draft?.text ?? value?.text ?? '', tab.history)
    editor.restorePosition(tab.position)
  } else {
    editor.setMarkdown(draft?.text ?? value?.text ?? '')
    if (draft) {
      const length = draft.text.length
      editor.restorePosition({ anchor: Math.min(draft.anchor, length), head: Math.min(draft.head, length), scroll: draft.scroll ?? 0 })
    }
  }
  switching = false
  void syncWindow()
  writing.clearContext()
  writing.review(null)
  update(tab ? tab.draft ? '未保存' : '已打开' : draft ? '已恢复未保存草稿' : value ? '已打开' : '新文档')
  updateCounters()
  editor.focus()
}

function currentTab(): DesktopTab {
  return {
    path: state.path, title: state.title, file, recovery: recoveryBase, draft: currentDraft(), position: editor.getPosition(),
    mode: state.mode, readonly: !!state.presentation.readonly, conflict: diskConflict, moves: stagedImageMoves, buffer: editor.captureBuffer(),
  }
}

function captureTab() {
  if (state.path || state.dirty || inactiveTabs.size) inactiveTabs.set(activeTab, currentTab())
}

async function activateTab(id: number, keepCurrent = true) {
  if (saving) await saving.catch(() => false)
  const tab = inactiveTabs.get(id)
  if (!tab) return
  if (keepCurrent) captureTab()
  inactiveTabs.delete(id)
  activeTab = id
  setDocument(tab.file, tab.recovery, tab)
  scheduleAutosave()
  await checkpoint()
}

async function removeTab(id: number) {
  if (id !== activeTab) {
    inactiveTabs.delete(id)
    update()
    await syncWindow()
    await checkpoint()
    return
  }
  const next = [...inactiveTabs.keys()].sort((a, b) => a - b).at(-1)
  if (next !== undefined) await activateTab(next, false)
  else {
    activeTab = ++nextTab
    setDocument(null)
    await checkpoint()
  }
}

async function closeTab(id: number) {
  if (inactiveTabs.get(id)?.draft) await activateTab(id)
  if (id === activeTab && !await canLeave()) return false
  await removeTab(id)
  return true
}

async function detachTab(id: number) {
  if (opening || confirmingClose) throw new Error('请等待当前文档操作完成后再移动标签页')
  if (saving) await saving
  const source = id === activeTab ? currentTab() : inactiveTabs.get(id)
  if (!source || !inactiveTabs.size) return
  const { buffer, moves, ...metadata } = source
  const tab: DetachedTab = { ...metadata, moves: [...moves], history: buffer.exportHistory() }
  // 交接期间冻结原窗口，避免快照发出后又输入、自动保存或重复拖出同一页。
  const app = document.getElementById('app')!
  detaching = app.inert = true
  window.clearTimeout(autoSaveTimer)
  try {
    update('正在移到新窗口…')
    await invoke('document_window_new', { tab })
    await removeTab(id)
    update('已移到新窗口')
  } finally {
    detaching = app.inert = false
    scheduleAutosave()
    editor.focus()
  }
}

async function canCloseWindow() {
  const original = activeTab
  if (!await canLeave()) return false
  const dirtyTabs = [...inactiveTabs].filter(([, tab]) => tab.draft).map(([id]) => id)
  for (const id of dirtyTabs) {
    await activateTab(id)
    if (!await canLeave()) return false
  }
  if (activeTab !== original) await activateTab(original)
  return true
}

async function canLeave() {
  if (saving) await saving
  if (!state.dirty || (!recoveryBase && text() === (file?.text ?? ''))) return true
  const option = await choose('未保存的编辑', '离开“' + state.title + '”前保存编辑。', [
    { value: 'cancel', label: '继续编辑' }, { value: 'discard', label: '放弃更改' },
    { value: 'save', label: '保存', primary: true },
  ])
  if (option === 'discard') return confirmDiscard(state.title)
  return option === 'save' && await saveFile() && !state.dirty
}

async function confirmDiscard(title: string) {
  return await choose('放弃未保存的编辑？', '「' + title + '」中未保存的修改将被丢弃。', [
    { value: 'cancel', label: '继续编辑', autofocus: true },
    { value: 'discard', label: '确认放弃' },
  ]) === 'discard'
}

async function openPaths(paths: string[]) {
  for (const path of paths) await openPath(path)
}

async function openPath(path: string, line?: number, keepCurrent = true, anchor?: string) {
  if (keepCurrent && path !== state.path && await invoke<boolean>('document_in_other_window', { path, focus: true, line, anchor })) return false
  return loadPath(path, line, !keepCurrent)
}

async function checkOtherWindows(path: string) {
  if (await invoke<boolean>('document_in_other_window', { path, focus: false })) {
    throw new Error('文件正在其他窗口中编辑，请先关闭对应标签页')
  }
}

async function openRecent(path: string) {
  try {
    await openPath(path)
  } catch {
    const choice = await choose('无法打开最近文件', '文档可能已移动或暂时无法访问。', [
      { value: 'cancel', label: '取消', autofocus: true },
      { value: 'forget', label: '移出记录' },
      { value: 'pick', label: '重新选择文件', primary: true },
    ])
    if (choice === 'pick') {
      const replacement = await open({ filters: [markdownFilter] })
      if (!replacement) return
      await openPath(replacement)
      if (replacement === path) return
    } else if (choice !== 'forget') return
    settings.recent = await native.recent(path, true)
  }
}

async function loadPath(path: string, line: number | undefined, replace = false, preloaded?: FileSnapshot | null) {
  if (opening) return false
  opening = true
  try {
    if (path === state.path && !replace) {
      if (line) {
        const from = lineOffset(text(), line)
        editor.select({ anchor: from, head: from })
      }
      editor.focus()
      return true
    }
    if (saving) await saving.catch(() => false)
    const value = preloaded ?? await native.read(path)
    if (!replace) {
      const existing = [...inactiveTabs.entries()].find(([, tab]) => tab.path === value.path)
      if (existing) await activateTab(existing[0])
      else if (value.path !== state.path) {
        captureTab()
        activeTab = ++nextTab
        setDocument(value)
      }
    } else {
      setDocument(value)
    }
    if (line) {
      const offset = lineOffset(text(), line)
      editor.select({ anchor: offset, head: offset })
    }
    await checkpoint()
    settings.recent = await native.recent(value.path) ?? settings.recent
    return true
  } finally {
    opening = false
    if (pendingWindowRequest && loaded && !drainingWindowRequest) {
      void loadWindowRequest()?.catch(error => update(reason(error)))
    }
  }
}

function loadWindowRequest() {
  if (!loaded || detaching || (opening && !drainingWindowRequest)) {
    pendingWindowRequest = true
    return
  }
  if (!drainingWindowRequest) {
    drainingWindowRequest = (async () => {
      // 持续消费排队到达的外部打开事件，避免处理期间新来的请求被迫等到 1.65s 定时轮询。
      for (;;) {
        pendingWindowRequest = false
        const request = await invoke<WindowOpenRequest | null>('document_window_request')
        if (!request) {
          if (pendingWindowRequest) continue
          break
        }
        try {
          if (await loadPath(request.path, request.line, false, request.file) && request.anchor) await visit('#' + request.anchor)
        } finally { await syncWindow() }
      }
    })().finally(() => {
      drainingWindowRequest = undefined
      if (pendingWindowRequest && !opening) void loadWindowRequest()?.catch(error => update(reason(error)))
    })
  }
  return drainingWindowRequest
}

async function saveFile(as = false, silently = false): Promise<boolean> {
  if (saving) return saving
  const initial = revision
  const attempt = writeFile(as, silently)
  saving = attempt
  try {
    return await attempt
  } finally {
    saving = null
    if (state.dirty && diskConflict === undefined && revision !== initial) scheduleAutosave()
  }
}

async function writeFile(as: boolean, silently: boolean) {
  const id = documentId
  const oldPath = state.path
  let path = oldPath
  let expected = file?.version ?? recoveryBase?.baseVersion ?? null
  if (as || !path) {
    if (silently) return false
    path = await save({ defaultPath: oldPath ?? state.title, filters: [markdownFilter] })
    if (!path || id !== documentId) return false
    if ([...inactiveTabs.values()].some(tab => tab.path === path)) throw new Error('目标文档已在另一标签页打开，请先关闭对应标签页')
    if (path !== oldPath) {
      expected = await native.version(path)
      if (expected !== null) await checkOtherWindows(path)
    }
  }
  const bom = file?.bom ?? recoveryBase?.bom ?? false
  if (diskConflict !== undefined && path === oldPath) {
    if (silently) return false
    return resolveConflict(path, text(), bom)
  }
  try {
    return await saveTo(path, expected, oldPath, bom, id)
  } catch (error) {
    if ((error as { kind?: string })?.kind !== 'conflict') throw error
    if (path !== oldPath) {
      update('目标文件已被修改，请重新选择保存位置')
      return false
    }
    diskConflict = await native.version(path)
    update('磁盘文件有变化，保存时可处理冲突')
    if (!silently) return resolveConflict(path, text(), bom)
    return false
  }
}

async function saveTo(path: string, expected: string | null, source: string | null, bom: boolean, id: number) {
  const sourceDir = source && path !== source && await dirname(source)
  const targetDir = sourceDir && await dirname(path)
  const moved = sourceDir && targetDir && sourceDir !== targetDir
  const links = moved ? relativeReferences(text()) : []
  if (links.length && source && sourceDir && targetDir) {
    const images = links.filter(link => link.image).length
    const action = await choose('保留本地引用', `另存位置变更，文档含 ${links.length} 个相对引用。`, [
      { value: 'cancel', label: '取消', autofocus: true },
      ...(images ? [{ value: 'copy', label: '复制图片到新位置' }] : []),
      { value: 'keep', label: '继续使用原引用', primary: true },
    ])
    if ((action !== 'copy' && action !== 'keep') || id !== documentId) return false
    // 资源处理与保存使用同一份正文，完成前避免编辑导致新旧路径混用。
    editor.setPresentation({ ...state.presentation, readonly: true })
    try {
      const original = text()
      const references = relativeReferences(original)
      const converted: string[] = []
      const copied = new Map<string, string>()
      for (const link of references) {
        if (action === 'copy' && link.image) {
          let result = copied.get(link.path)
          if (!result) {
            result = (await invoke<Relocated>('image_copy_for_document', { document: source, destination: path, image: link.path })).path
            copied.set(link.path, result)
          }
          converted.push(assetPath(result))
        } else {
          const target = await resolvePath(sourceDir, link.path)
          const relative = relativeResource(targetDir, target, /^[a-z]:|^\\\\/i.test(targetDir))
          converted.push(relative.startsWith('//') ? '%2F%2F' + assetPath(relative.slice(2)) : assetPath(relative))
        }
      }
      const content = rewriteReferences(original, references, converted)
      const saved = await native.write(path, content, bom, expected)
      await afterSave(saved, id, content, content !== original)
      return true
    } finally {
      editor.setPresentation(state.presentation)
    }
  }
  const current = text()
  await afterSave(await native.write(path, current, bom, expected), id, current)
  return true
}

async function resolveConflict(path: string, current: string, bom: boolean) {
  const id = documentId
  const previousVersion = await native.version(path)
  const selected = await choose('磁盘文件有变化', path, [
    { value: 'cancel', label: '继续编辑' }, { value: 'reload', label: '载入磁盘' },
    { value: 'copy', label: '另存副本', primary: true }, { value: 'overwrite', label: '覆盖磁盘' },
  ])
  if (id !== documentId) return false
  if (selected === 'reload' && previousVersion !== null) {
    if (state.dirty && !await confirmDiscard(state.title)) return false
    await openPath(path, 1, false)
    return true
  }
  if (selected === 'copy') {
    const copy = await save({ defaultPath: state.title.replace(/\.[^.]+$/, '') + '-副本.md', filters: [markdownFilter] })
    if (!copy || copy === path) return false
    return saveTo(copy, await native.version(copy), path, bom, id)
  }
  if (selected === 'overwrite') {
    await afterSave(await native.write(path, current, bom, previousVersion), id, current)
    return true
  }
  return false
}

async function afterSave(saved: FileSnapshot, id: number, content: string, rebased = false) {
  if (id !== documentId) return
  const changedPath = state.path !== saved.path
  if (changedPath) {
    images.clear()
    stagedImageMoves.clear()
  }
  file = saved
  recoveryBase = null
  diskConflict = undefined
  state.path = saved.path
  state.title = saved.name
  if (rebased) {
    const position = editor.getPosition()
    switching = true
    try { editor.setMarkdown(content); editor.restorePosition(position) }
    finally { switching = false }
    revision++
    updateCounters()
  }
  state.dirty = text() !== content
  await syncWindow()
  if (changedPath) settings.recent = await native.recent(saved.path).catch(() => settings.recent) ?? settings.recent
  update('已保存')
  await checkpoint()
  if (stagedImageMoves.size && !state.dirty) {
    // 等到文档引用已持久化才移动原图，防止保存失败留下失效链接；移入废纸篓失败不中断保存。
    const references = imageLinks(content).map(link => localImage(link.url)).filter(link => link !== null)
    const paths = [...stagedImageMoves]
    if (paths.length) {
      try {
        await invoke('image_remove', { paths, references, document: saved.path })
        stagedImageMoves.clear()
      } catch (error) {
        update('文档已保存，但清理原图失败：' + reason(error))
      }
    }
  }
  if (state.workspace) await refreshTree()
}

async function refreshTree(preferences = settings) {
  const root = state.workspace
  if (!root) {
    shell.setWorkspace([])
    return
  }
  const entries = await invoke<WorkspaceEntry[]>('workspace_tree', {
    root, hidden: preferences.hidden, all: preferences.allFiles, filter: preferences.fileGlob || null,
  })
  if (root === state.workspace) shell.setWorkspace(entries)
}

async function setWorkspace(path: string | null) {
  if (protocol.view.workspaceAllowed) await protocol.current(null)
  path = path ? await invoke<string>('workspace_root', { root: path }) : null
  state.workspace = settings.workspace = path
  shell.setSearchResults([])
  if (path) shell.setLeftOpen?.(true)
  await Promise.all([refreshTree(), protocol.workspace(path), persist()])
  await writeSession()
  update(path ? '已打开工作区' : '已关闭工作区')
}

function renderedImage(url: string) {
  let image = images.get(url)
  if (!image) {
    image = resolveImage(state.path, url, settings.remoteImages)
    images.set(url, image)
    // 解析失败返回空串时不永久缓存，补全图片或开启远程图片后可重新加载。
    void image.then(value => { if (!value && images.get(url) === image) images.delete(url) })
  }
  return image
}

async function visit(url: string) {
  if (url.startsWith('#')) {
    let id = url.slice(1)
    try { id = decodeURIComponent(id) } catch { /* 保留原始锚点文本。 */ }
    const heading = outline.find(entry => entry.id === id) ?? editor.getOutline().find(entry => entry.id === id)
    if (heading) editor.select({ anchor: heading.from, head: heading.from })
    return
  }
  if (/^(https?:|mailto:)/i.test(url)) {
    await invoke('visit_link', { url })
    return
  }
  const [relative, anchor] = url.split('#', 2)
  const path = localImage(relative)
  if (state.path && path && /\.(?:md|markdown|txt|mdown|mdx|qmd|rmd)$/i.test(path)) {
    const absolute = /^[/\\]|^[a-z]:[/\\]/i.test(path) ? path : await join(await dirname(state.path), path)
    // 目标文档在同窗标签页中打开，原稿、撤销记录和草稿均由原标签页保留。
    if (await openPath(absolute, undefined, true, anchor) && anchor) await visit('#' + anchor)
  }
}

async function addImages(files?: File[], target = bind(documentId, revision, text(), interval(editor.getSelection()))) {
  if (state.presentation.readonly) throw new Error('请先关闭只读模式')
  if (!state.path && !await saveFile()) return
  if (!state.path) return
  if (!files?.length) {
    const paths = await open({ multiple: true, filters: [imageFilter] })
    if (paths?.length) await addImagePaths(paths, target)
    return
  }
  const links = await insertImages(state.path, files)
  const location = relocate(target, documentId, revision, text())
  if (!location) throw new Error('原来的插入位置已改变，请重新选择')
  if (links.length) {
    editor.replace(location.from, location.to, links.join('\n'))
    editor.focus()
    update('已插入图片')
  }
}

async function addImagePaths(paths: string[], target = bind(documentId, revision, text(), interval(editor.getSelection()))) {
  if (state.presentation.readonly) throw new Error('请先关闭只读模式')
  if (!state.path && !await saveFile()) return
  const document = state.path
  if (!document) return
  const copied = await Promise.all(paths.map(image => invoke<Relocated>('image_copy', { document, image })))
  const location = relocate(target, documentId, revision, text())
  if (!location) throw new Error('原来的插入位置已改变，请重新选择')
  editor.replace(location.from, location.to, copied.map(item => '![](' + assetPath(item.path) + ')').join('\n'))
  editor.focus()
  update('已插入图片')
}

async function manageImages(mode: ImageMode) {
  if (state.presentation.readonly) throw new Error('请先关闭只读模式')
  const document = state.path
  if (!document) throw new Error('请先保存文档')
  const id = documentId
  const version = revision
  const content = text()
  const links = imageLinks(content).filter(link => localImage(link.url) !== null)
  if (!links.length) throw new Error('文档中没有可处理的本地图片')
  let endpoint = settings.uploadEndpoint
  if (mode === 'upload') {
    const description = settings.uploadService === 'picgo'
      ? '将文档引用的本地图片交给 PicGo 或 PicList。请先打开图床应用并启用本机上传服务。'
      : '将文档引用的本地图片上传到指定接口。接口需接收名为 file 的字段并返回 url。'
    const value = await readSetting('上传图片', description, endpoint)
    if (!value) return
    let target: URL
    try { target = new URL(value) } catch { throw new Error('请输入有效的 http 或 https 上传地址') }
    if (!['http:', 'https:'].includes(target.protocol)) throw new Error('上传地址须使用 http 或 https 协议')
    if (settings.uploadService === 'picgo' && value !== endpoint) {
      if (!['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname) || target.pathname !== '/upload') settings.uploadService = 'multipart'
    }
    settings.uploadEndpoint = endpoint = value
    await persist()
  }
  if (mode === 'move' && !await ask('保存文档后会把原图移入废纸篓。其他文档引用相同图片时可能需要更新路径。继续？')) return
  const replacements: string[] = []
  const originals: string[] = []
  for (const link of links) {
    const image = localImage(link.url)!
    if (mode === 'upload') replacements.push(await invoke<string>('image_upload', { document, image, endpoint, service: settings.uploadService }))
    else {
      const result = await invoke<Relocated>('image_copy', { document, image })
      replacements.push(assetPath(result.path))
      if (mode === 'move' && result.original) originals.push(result.original)
    }
  }
  if (id !== documentId || version !== revision) throw new Error('文档已变化，图片链接请重新处理')
  let start = 0
  const parts: string[] = []
  for (const [index, link] of links.entries()) {
    parts.push(content.slice(start, link.from), replacements[index])
    start = link.to
  }
  parts.push(content.slice(start))
  editor.replace(0, content.length, parts.join(''))
  for (const original of originals) stagedImageMoves.add(original)
  update(mode === 'upload' ? '图片已上传，保存后写入新链接' : '图片路径已更新')
}

type PluginRunner = (input: string) => Promise<string>

async function pluginIssues(title: string, detail: string, issues: string[]) {
  await choose(title, [detail, ...issues].join('\n'), [{ value: 'ok', label: '关闭', primary: true, autofocus: true }])
}

async function formatFiles(paths: string[], run: PluginRunner) {
  const changes: Array<FileSnapshot & { replacement: string }> = []
  const issues: string[] = []
  const parsed = new Set<string>()
  let same = 0
  update(`正在预览 ${paths.length} 份文档`)
  for (const path of paths) {
    try {
      const value = await native.read(path)
      if (parsed.has(value.path)) continue
      parsed.add(value.path)
      if (!markdownFilter.extensions.includes(value.name.split('.').at(-1)?.toLowerCase() ?? '')) {
        throw new Error('请选择 Markdown 文档')
      }
      if (value.path === state.path && (state.dirty || saving)) throw new Error('请先保存当前文档')
      const replacement = await run(value.text)
      if (value.text === replacement) same++
      else changes.push({ ...value, replacement })
    } catch (error) {
      issues.push(path + ' · ' + reason(error))
    }
  }
  if (!changes.length) {
    const detail = `没有需要写回的文档，${same} 份已符合格式`
    update(detail)
    if (issues.length) await pluginIssues('批量格式化结果', detail, issues)
    return
  }
  const selected = await reviewChanges('批量格式化',
    `${changes.length} 份有更改，${same} 份已符合格式。确认后将写回勾选的文件。`,
    changes, '保存所选文件', true, issues)
  if (!selected.size) { update('已取消批量格式化'); return }
  let written = 0
  const conflicts: string[] = []
  for (const entry of changes) {
    if (!selected.has(entry.path)) continue
    try {
      if (state.presentation.readonly) throw new Error('请先关闭只读模式')
      const active = entry.path === state.path
      if (active && (state.dirty || saving || file?.version !== entry.version)) throw new Error('当前文档已变化，请重新预览')
      const id = documentId
      const initial = revision
      // 每份文档沿用普通保存的版本检查、BOM 和原子写入。
      const saved = await native.write(entry.path, entry.replacement, entry.bom, entry.version)
      written++
      if (active && id === documentId && initial === revision) {
        file = saved
        editor.replace(0, entry.text.length, entry.replacement)
        await afterSave(saved, id, entry.replacement)
      }
    } catch (error) {
      conflicts.push(entry.path + ' · ' + reason(error))
    }
  }
  const detail = `已保存 ${written} 份文档${conflicts.length ? `，${conflicts.length} 项需查看` : ''}`
  update(detail)
  if (conflicts.length) await pluginIssues('批量格式化结果', detail, conflicts)
}

async function organizeImages(run: PluginRunner) {
  const current = file
  if (!current) throw new Error('请先保存文档')
  const id = documentId
  const version = revision
  const original = text()
  const stillCurrent = () => id === documentId && version === revision && current.path === state.path
  update('正在检查本文引用的本地图片')
  const plan = await planImageCollection(current, original, run)
  if (!stillCurrent()) throw new Error('文档已变化，请重新预览')
  if (!plan.updatedLinks) {
    const detail = '没有需要更新的本地图片链接'
    update(detail)
    if (plan.issues.length) await pluginIssues('图片整理结果', detail, plan.issues)
    return
  }
  const selected = await reviewChanges('图片整理',
    `将 ${plan.count} 张图片归集到 ${plan.folder}，并更新 ${plan.updatedLinks} 处链接。`,
    [{ ...current, text: original, replacement: plan.replacement }], '复制并更新链接', false, plan.issues)
  if (!selected.size) { update('已取消图片整理'); return }
  if (!stillCurrent() || state.presentation.readonly) throw new Error('文档已变化或处于只读模式，请重新预览')
  await invoke('image_collect', { document: current.path, copies: plan.copies })
  if (!stillCurrent() || state.presentation.readonly) throw new Error('图片已归集，文档已变化，请重新生成链接')
  editor.replace(0, original.length, plan.replacement)
  editor.focus()
  update(`已更新 ${plan.updatedLinks} 处图片链接，可撤销`)
}

async function performExport(format: ExportFormat) {
  const extension = formatExtensions[format]
  const path = await save({ defaultPath: state.title.replace(/\.[^.]+$/, '') + '.' + extension, filters: [{ name: format, extensions: [extension] }] })
  if (!path) return
  await exportTo(path, format)
}

async function exportTo(path: string, format: ExportFormat) {
  if (exporting) throw new Error('已有文档正在导出')
  exporting = true
  update('正在导出 ' + format.toUpperCase())
  try {
    const source = state.path
    const content = text()
    if (visual.has(format)) {
      const active = themes.find(theme => theme.id === settings.theme)
      const html = await exportHtml(content, state.title, { resolveImage: url => resolveImage(source, url, false) }, active, format === 'plain-html', shell.getAppearance())
      await invoke('export_document', { path, html, format })
    } else await invoke('pandoc_export', { path, text: content, format, source })
    lastExport = format
    update('已导出 ' + format.toUpperCase())
  } finally { exporting = false }
}

async function reviewMcp() {
  const proposal = protocol.proposals[0]
  if (!proposal) return
  if (file?.path !== proposal.path) {
    // 用标签页打开审阅目标，保留发起审阅时的编辑稿。
    await openPath(proposal.path)
    if (file?.path !== proposal.path) return
  }
  if (file?.version !== proposal.version) {
    if (await choose('建议引用的版本已变化', '请让 MCP 客户端重新读取后提交建议。', [
      { value: 'keep', label: '保留建议' }, { value: 'dismiss', label: '移除此建议', primary: true },
    ]) === 'dismiss') await protocol.resolve(proposal.id)
    return
  }
  const baseRevision = text() === file.text ? revision : -1
  const target = bind(documentId, baseRevision, file.text, { from: proposal.from, to: proposal.to })
  const item = suggestion('mcp', proposal.summary || 'MCP 修改建议', target, proposal.replacement, proposal.id)
  if (!item.view.hunks) {
    await protocol.resolve(proposal.id)
    update('建议与文档一致')
    return
  }
  writing.review(item)
}

async function act(action: ShellAction) {
  if (!loaded) return '正在载入应用，请稍后重试'
  if (detaching) return '正在移动标签页，请稍后重试'
  try {
    await dispatch(action)
  } catch (error) {
    const detail = reason(error)
    update(detail)
    return detail
  }
}

function setPlugins(entries: PluginInfo[]) {
  plugins = entries
  shell.setPlugins(entries)
}

async function installPlugin(path: string) {
  const entries = await invoke<PluginInfo[]>('plugin_install', { path })
  setPlugins(entries)
  return entries
}

function pluginMarketSource() {
  return resolvePluginMarketSource(settings.pluginMarketSource)
}

async function loadPluginMarket(source?: string, refresh = false) {
  if (!loaded) throw new Error('正在载入应用，请稍后重试')
  const url = resolvePluginMarketSource(source?.trim() || settings.pluginMarketSource)
  const catalog = await invoke<PluginCatalog>('plugin_market_list', {
    source: url, refresh,
  })
  if (source !== undefined) {
    const previous = settings.pluginMarketSource
    settings.pluginMarketSource = catalog.source === officialPluginMarket ? '' : catalog.source ?? ''
    try {
      await persist()
    } catch (error) {
      settings.pluginMarketSource = previous
      throw error
    }
  }
  return catalog
}

async function installMarketPlugin(source: string | null, plugin: MarketPlugin) {
  const result = await invoke<{ installed: PluginInfo[]; catalog: PluginCatalog }>('plugin_market_install', {
    source, id: plugin.id, sha256: plugin.sha256,
  })
  setPlugins(result.installed)
  update(plugin.availability === 'update' ? '已更新 ' + plugin.name : '已安装 ' + plugin.name)
  return result.catalog
}

async function applyTitlebar(material: TitlebarMaterial) {
  const view = await invoke<TitlebarView>('titlebar_apply', { material })
  shell.setTitlebar(view)
}

const updatePreferences: UpdatePreferences = {
  enabled: () => settings.autoCheckUpdates,
  async save(enabled) {
    const prior = settings.autoCheckUpdates
    settings.autoCheckUpdates = enabled
    try { await persist() }
    catch (error) { settings.autoCheckUpdates = prior; throw error }
  },
}

async function findAppUpdate(source: UpdateSource) {
  if (await invoke<boolean>('update_package')) return checkPublishedPackage({
    source,
    beforeInstall: checkpoint,
    async save(version) {
      const path = await save({ defaultPath: `Inkletter_${version}.deb`, filters: [{ name: 'DEB', extensions: ['deb'] }] })
      if (path) await invoke('update_save_package', { version, path })
      return path
    },
  })
  const release = await invoke<ReleaseInfo | null>('update_check', { source })
  return release && {
    ...release,
    kind: 'install' as const,
    async apply(report: (progress: UpdateProgress) => void) {
      // 原生更新会退出或重启应用，必须先处理未保存的文档和恢复草稿。
      if (!await canLeave()) return false
      await checkpoint()
      await invoke('update_install', { version: release.version, source, progress: new Channel<UpdateProgress>(report) })
    },
  }
}

function checkAppUpdate() {
  showUpdate(findAppUpdate, undefined, updatePreferences)
}

async function dispatch(action: ShellAction) {
  switch (action.type) {
    case 'new':
      if (saving) await saving.catch(() => false)
      if (state.path || state.dirty) { captureTab(); activeTab = ++nextTab; setDocument(null); await checkpoint() }
      else editor.focus()
      break
    case 'new-window':
      await invoke('document_window_new')
      break
    case 'open': {
      const paths = await open({ filters: [markdownFilter], multiple: true })
      if (paths?.length) await openPaths(paths)
      break
    }
    case 'open-path': await openPath(action.path, action.line); break
    case 'open-recent': await openRecent(action.path); break
    case 'forget-recent':
      settings.recent = await native.recent(action.path, true)
      update('已移出最近打开记录')
      break
    case 'reveal-file': await invoke('workspace_reveal', { root: await dirname(action.path), path: action.path }); break
    case 'document-history': {
      if (!state.path) break
      if (state.presentation.readonly) throw new Error('请先关闭只读模式')
      const path = state.path
      const before = text()
      const id = documentId
      const historical = await browseHistory(path, state.title, before)
      if (historical === undefined || documentId !== id) break
      if (before !== text()) throw new Error('文档已有新的编辑，请重新打开历史对比')
      await keepCurrentVersion(path, before)
      if (id !== documentId || before !== text()) break
      editor.replace(0, before.length, historical)
      update('已恢复历史版本，恢复前的正文已存入文档历史')
      await checkpoint()
      break
    }
    case 'document-tab': {
      const { id, operation } = action
      if (id !== activeTab && !inactiveTabs.has(id)) break
      if (operation === 'close') await closeTab(id)
      else if (operation === 'detach') await detachTab(id)
      else {
        await activateTab(id)
        if (operation === 'save') await saveFile()
        if (operation === 'close-others') {
          for (const other of [...inactiveTabs.keys()]) {
            if (!await closeTab(other)) break
          }
        }
      }
      break
    }
    case 'restore-session':
      settings.restoreSession = action.enabled
      if (!action.enabled) settings.desktopSession = null
      await persist()
      await writeSession()
      update(action.enabled ? '下次启动将恢复工作区和标签页' : '已关闭工作区恢复')
      break
    case 'check-update': checkAppUpdate(); break
    case 'about': showAbout(); break
    case 'markdown-default': {
      const result = await invoke<'applied' | 'systemSettings' | 'finder'>('markdown_default')
      if (result === 'applied') update('墨笺已是 Markdown 的默认打开方式')
      else if (result === 'systemSettings') update('已打开默认应用设置，请将 .md 和 .markdown 设为墨笺')
      else await choose('设置 Markdown 默认打开方式',
        '在 Finder 选中 .md 文件，打开「显示简介」，将「打开方式」设为 墨笺，再点「全部更改」。',
        [{ value: 'ok', label: '好', primary: true, autofocus: true }])
      break
    }
    case 'reopen': {
      settings.recent = (await native.preferences())?.recent ?? settings.recent
      const path = settings.recent.find(path => path !== state.path)
      if (path) await openRecent(path)
      else update('没有其他最近打开的文档')
      break
    }
    case 'open-folder': {
      const path = await open({ directory: true, defaultPath: state.workspace ?? undefined })
      if (path) await setWorkspace(path)
      break
    }
    case 'close-folder':
      await setWorkspace(null)
      break
    case 'save': await saveFile(); break
    case 'save-as': await saveFile(true); break
    case 'reload':
      if (state.path && await canLeave()) await openPath(state.path, 1, false)
      break
    case 'mode':
      state.mode = action.mode
      editor.setMode(action.mode)
      editor.focus()
      update('')
      break
    case 'print': await print(text(), { resolveImage: renderedImage }, themes.find(theme => theme.id === settings.theme), shell.getAppearance()); break
    case 'export': await performExport(action.format); break
    case 'export-again':
      if (lastExport) await performExport(lastExport)
      else update('请先执行一次导出')
      break
    case 'import': {
      const path = await open({ filters: [{ name: 'Pandoc', extensions: ['docx', 'epub', 'odt', 'html', 'tex', 'rtf', 'rst', 'textile', 'opml', 'org'] }] })
      if (!path) break
      const stem = path.split(/[/\\]/).pop()!.replace(/\.[^.]+$/, '')
      const destination = await save({ defaultPath: stem + '.md', filters: [markdownFilter] })
      if (!destination) break
      await invoke('pandoc_import', { path, destination })
      await openPath(destination)
      break
    }
    case 'theme-import':
    case 'theme-import-typora':
    case 'theme': {
      const path = action.type === 'theme' ? typoraThemePaths.find(path => typoraThemeId(path) === action.id) : undefined
      if (action.type === 'theme' && !path) {
        themeSelection++
        settings.theme = action.id
        syncThemeMenu()
        await persist()
        break
      }
      if (importingThemes) {
        update('主题正在导入，请稍后切换')
        break
      }
      importingThemes = true
      try {
        if (action.type === 'theme-import-typora') update('正在导入主题')
        const paths = path ? [path] : action.type === 'theme-import-typora'
          ? await refreshTyporaThemes()
          : await open({ multiple: true, filters: [{ name: 'CSS 主题', extensions: ['css'] }] })
        if (paths?.length) await addThemes(paths)
        else if (action.type === 'theme-import-typora') update('未找到本机 Typora 主题，可直接导入主题 CSS')
      } finally {
        importingThemes = false
      }
      break
    }
    case 'theme-remove': {
      const target = themes.find(theme => theme.id === action.id && !theme.swatch)
      if (!target) break
      if (!await ask(`确认删除已导入的主题「${target.name}」？`)) break
      await invoke('theme_remove', { id: target.id })
      themes = themes.filter(theme => theme.id !== target.id)
      for (const [path, id] of Object.entries(settings.typoraThemes)) {
        if (id === target.id) delete settings.typoraThemes[path]
      }
      if (settings.theme === target.id) settings.theme = 'default'
      syncThemeMenu()
      await persist()
      update(`已删除主题「${target.name}」`)
      break
    }
    case 'typora-config-import': await migrateTyporaPreferences(); break
    case 'format': editor.format(action.format); editor.focus(); break
    case 'undo': editor.undo(); editor.focus(); break
    case 'redo': editor.redo(); editor.focus(); break
    case 'outline': editor.select({ anchor: action.from, head: action.from }); editor.focus(); break
    case 'presentation':
      state.presentation = action.value
      editor.setPresentation(action.value)
      update()
      if (settings.spellcheck !== action.value.spellcheck) {
        settings.spellcheck = action.value.spellcheck
        await persist()
      }
      break
    case 'autosave':
      state.autosave = settings.autosave = action.enabled
      scheduleAutosave()
      await persist()
      update(action.enabled ? '自动保存已启用' : '自动保存已关闭')
      break
    case 'animations':
      state.animations = settings.animations = action.enabled
      update(action.enabled ? '界面动画已启用' : '界面动画已关闭')
      await persist()
      break
    case 'document-width': {
      const prior = settings.documentWidth
      state.documentWidth = settings.documentWidth = action.width
      update()
      try { await persist() }
      catch (error) {
        state.documentWidth = settings.documentWidth = prior
        update()
        throw error
      }
      break
    }
    case 'titlebar-zoom':
      if (macTitlebar) await invoke('titlebar_zoom', {
        animate: settings.animations && !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      })
      break
    case 'sidebar-resize':
      settings[action.side === 'left' ? 'leftSidebarWidth' : 'rightSidebarWidth'] = action.width
      await persist()
      break
    case 'copy-markdown': case 'cut': {
      const range = interval(editor.getSelection())
      if (range.from === range.to || (action.type === 'cut' && state.presentation.readonly)) break
      const selected = text().slice(range.from, range.to)
      const target = bind(documentId, revision, text(), range)
      if (!await copyTextToClipboard(selected)) throw new Error('无法写入剪贴板')
      if (action.type === 'cut' && !state.presentation.readonly) {
        const location = relocate(target, documentId, revision, text())
        if (!location) throw new Error('原选区已变化，请重新剪切')
        editor.replace(location.from, location.to, '')
        update('已剪切')
      } else update('已复制 Markdown')
      break
    }
    case 'copy-html': {
      const { from, to } = interval(editor.getSelection())
      if (from === to) break
      const html = renderMarkdown(text().slice(from, to), { resolveImage: renderedImage })
      if ('ClipboardItem' in window && navigator.clipboard?.write) {
        // WebKit 要求在点击回调中发起写入，异步渲染的结果由 ClipboardItem 接收。
        const data = html.then(value => new Blob([value], { type: 'text/html' }))
        await navigator.clipboard.write([new ClipboardItem({ 'text/html': data })])
      } else if (!await copyTextToClipboard(await html)) throw new Error('无法写入剪贴板')
      update('已复制 HTML')
      break
    }
    case 'paste': case 'paste-plain': {
      if (state.presentation.readonly) break
      const target = bind(documentId, revision, text(), interval(editor.getSelection()))
      const clipboard = navigator.clipboard
      let value = ''
      let files: File[] = []
      try {
        if (action.type === 'paste' && clipboard?.read) {
          const items = await clipboard.read()
          const pictures = items.flatMap(item => {
            const mediaType = item.types.find(type => type.startsWith('image/'))
            return mediaType ? [item.getType(mediaType)] : []
          })
          if (pictures.length) {
            files = (await Promise.all(pictures)).map(blob => new File([blob], '粘贴图片', { type: blob.type }))
          } else {
            const item = items.find(item => item.types.includes('text/plain'))
            if (item) value = await (await item.getType('text/plain')).text()
          }
        } else value = await clipboard.readText()
      } catch (error) {
        if (error instanceof DOMException && error.name !== 'NotAllowedError') throw error
        throw new Error(`无法读取剪贴板，可使用 ${macTitlebar ? '⌘V' : 'Ctrl+V'} 粘贴`)
      }
      if (files.length) { await addImages(files, target); break }
      const location = relocate(target, documentId, revision, text())
      if (location && value) editor.pasteText(location.from, location.to, value)
      break
    }
    case 'find':
      if (action.operation.startsWith('replace') && state.presentation.readonly) throw new Error('请先关闭只读模式')
      update(find(editor, action.query, action.operation))
      break
    case 'find-options':
      settings.findOptions = action.options
      await persist()
      break
    case 'remote-images': {
      settings.remoteImages = action.enabled
      state.remoteImages = action.enabled
      images.clear()
      await persist()
      // 重新应用当前编辑模式，触发已打开文档重新解析远程图片。
      if (state.mode === 'live') {
        editor.setMode('source')
        editor.setMode('live')
      }
      update(action.enabled ? '已开启远程图片加载' : '已关闭远程图片加载')
      break
    }
    case 'search-workspace': {
      const sequence = ++workspaceSearch
      const root = state.workspace
      if (!root || !action.text) { shell.setSearchResults([]); break }
      const report = await invoke<import('./contracts').SearchReport>('workspace_search', { root, text: action.text, regex: action.regex, hidden: settings.hidden })
      if (sequence === workspaceSearch && root === state.workspace) shell.setSearchResults(report.matches, report)
      break
    }
    case 'workspace-filter': {
      const option = action.option
      const next = { ...settings }
      if (option === 'glob') {
        const glob = await readSetting('筛选文件树', '按工作区相对路径匹配。例如 **/*.md。留空可清除规则。', settings.fileGlob, 'text')
        if (glob === null) break
        next.fileGlob = glob
      } else if (option === 'hidden') next.hidden = !next.hidden
      else next.allFiles = !next.allFiles
      await refreshTree(next)
      settings = next
      state.workspaceFilter = { hidden: next.hidden, all: next.allFiles, glob: next.fileGlob }
      await persist()
      update()
      break
    }
    case 'window-view': {
      if (action.operation === 'fullscreen') {
        const current = getCurrentWindow()
        await current.setFullscreen(!await current.isFullscreen())
      } else {
        const delta = action.operation === 'zoom-in' ? 0.1 : -0.1
        const zoom = action.operation === 'zoom-default' ? 1 : Math.round(Math.max(0.6, Math.min(2.4, settings.zoom + delta)) * 10) / 10
        await getCurrentWebview().setZoom(zoom)
        if (macTitlebar) document.documentElement.style.setProperty('--yy-titlebar-zoom', String(zoom))
        settings.zoom = zoom
        await persist()
        update('缩放 ' + Math.round(zoom * 100) + '%')
      }
      break
    }
    case 'titlebar-material':
      if (macTitlebar) {
        await applyTitlebar(action.material)
        settings.titlebarMaterial = action.material
        await persist()
      }
      break
    case 'workspace-create': {
      const root = state.workspace
      if (!root) break
      const path = await invoke<string>('workspace_create', { root, parent: action.parent, name: action.name, folder: action.folder })
      await refreshTree()
      if (!action.folder) await openPath(path)
      break
    }
    case 'workspace-reveal': {
      if (state.workspace) await invoke('workspace_reveal', { root: state.workspace, path: action.path })
      break
    }
    case 'workspace-rename': {
      const root = state.workspace
      if (!root) break
      if (saving) await saving
      await checkOtherWindows(action.path)
      const path = await invoke<string>('workspace_rename', { root, path: action.path, name: action.name })
      const movedPath = (old: string | null) => old && (old === action.path || old.startsWith(action.path + '/') || old.startsWith(action.path + '\\'))
        ? path + old.slice(action.path.length) : null
      for (const tab of inactiveTabs.values()) {
        const target = movedPath(tab.path)
        if (!target) continue
        tab.path = target
        tab.title = target.split(/[/\\]/).pop()!
        if (tab.file) { tab.file.path = target; tab.file.name = tab.title }
        for (const draft of [tab.recovery, tab.draft]) {
          if (draft) { draft.path = target; draft.title = tab.title }
        }
      }
      if (state.path === action.path || state.path?.startsWith(action.path + '/') || state.path?.startsWith(action.path + '\\')) {
        const updated = path + state.path.slice(action.path.length)
        const updatedName = updated.split(/[/\\]/).pop()!
        if (file) { file.path = updated; file.name = updatedName }
        if (recoveryBase) { recoveryBase.path = updated; recoveryBase.title = updatedName }
        state.path = updated
        state.title = updatedName
        images.clear()
        await syncWindow()
        await checkpoint()
      }
      await refreshTree()
      update('已重命名')
      await syncWindow()
      await checkpoint()
      break
    }
    case 'workspace-trash': {
      const root = state.workspace
      if (!root) break
      await checkOtherWindows(action.path)
      if ([...inactiveTabs.values()].some(tab => tab.path === action.path || tab.path?.startsWith(action.path + '/') || tab.path?.startsWith(action.path + '\\'))) {
        throw new Error('请先关闭此文件或文件夹下已打开的标签页')
      }
      const active = state.path === action.path || state.path?.startsWith(action.path + '/') || state.path?.startsWith(action.path + '\\')
      if (active && !await canLeave()) break
      await invoke('workspace_trash', { root, path: action.path })
      if (active) { setDocument(null); await checkpoint() }
      await refreshTree()
      break
    }
    case 'image-import': await addImages(action.files); break
    case 'images': await manageImages(action.mode); break
    case 'ai-provider-save':
    case 'ai-provider-remove':
    case 'ai-key-migrate':
    case 'ai-model-select': {
      const notice = await writing.configure(action)
      if (notice) update(notice)
      break
    }
    case 'ai-prompts': {
      const previous = settings.aiPrompts
      const next = normalizePrompts(action.prompts)
      settings.aiPrompts = next
      try {
        await persist()
      } catch (error) {
        if (settings.aiPrompts === next) settings.aiPrompts = previous
        throw error
      }
      writing.setPrompts(next)
      break
    }
    case 'ai-skill-import': case 'ai-skill-remove': {
      const previous = settings.aiSkills ?? []
      if (action.type === 'ai-skill-import') {
        const paths = await open({ title: '导入 SKILL.md', multiple: true, filters: [markdownFilter] })
        if (!paths?.length) break
        const files = await Promise.all(paths.map(path => native.read(path)))
        settings.aiSkills = mergeSkills(previous, await Promise.all(files.map(file => parseSkill(file.text, file.name))))
      } else settings.aiSkills = previous.filter(skill => skill.name !== action.name)
      try { await persist() }
      catch (error) { settings.aiSkills = previous; throw error }
      writing.setSkills(settings.aiSkills)
      break
    }
    case 'ai-agent-approval-mode': {
      if (writing.view.pending) throw new Error('请先结束当前生成')
      const previous = settings.aiAgentApprovalMode
      settings.aiAgentApprovalMode = action.mode
      try { await persist() }
      catch (error) { settings.aiAgentApprovalMode = previous; throw error }
      writing.setAgentApprovalMode(action.mode)
      break
    }
    case 'ai-agent-approval': writing.decideAgentApproval(action.id, action.allow); break
    case 'ai-context': {
      if (action.scope !== 'files') {
        writing.preview(action.scope, editor, documentId, revision, state.title)
        break
      }
      const paths = await open({ multiple: true, filters: [markdownFilter] })
      if (!paths?.length) break
      const items = await Promise.all(paths.map(path => native.read(path)))
      writing.files(items.map(({ name, text }) => ({ name, text })))
      break
    }
    case 'ai-context-clear': writing.clearContext(); break
    case 'ai-model-detect': await writing.detectActiveModel(); break
    case 'ai-attach': {
      const chat = writing.view.conversations?.active
      const files = action.images ? await clipboardImages(action.images)
        : await readAttachments('ai_read_attachment', action.paths ?? await open({ title: '添加 AI 附件', multiple: true }) ?? [])
      await writing.addAttachments(files, chat)
      break
    }
    case 'ai-attachment-remove': writing.removeAttachment(action.id); break
    case 'ai-send': await writing.send(action.intent, action.prompt, editor, documentId, revision,
      { agent: action.agent, skill: action.skill, writable: !state.presentation.readonly }); break
    case 'ai-insert-reply':
      if (state.presentation.readonly) throw new Error('请先关闭只读模式')
      writing.insertReply(action.message, editor, documentId, revision)
      break
    case 'ai-cancel': await writing.cancel(); break
    case 'ai-retry': await writing.retry(); break
    case 'ai-clear': await writing.clear(); break
    case 'ai-chat-new': case 'ai-chat-select': case 'ai-chat-rename': case 'ai-chat-remove': case 'ai-compress':
      await writing.manageChat(action); break
    case 'plugin-install': {
      const path = await open({ filters: [{ name: '墨笺插件', extensions: ['json'] }] })
      if (path) await installPlugin(path)
      break
    }
    case 'plugin-enabled':
      setPlugins(await invoke<PluginInfo[]>('plugin_set_enabled', { id: action.id, enabled: action.enabled }))
      break
    case 'plugin-remove':
      setPlugins(await invoke<PluginInfo[]>('plugin_remove', { id: action.id }))
      break
    case 'plugin-run': {
      if (runningPluginTools) throw new Error('已有插件命令正在运行')
      const command = plugins.find(item => item.id === action.id && item.enabled)?.commands.find(item => item.id === action.command)
      if (!command) throw new Error('插件已停用、卸载或更新')
      const run = (input: string) => invoke<string>('plugin_run', { id: action.id, command: command.id, text: input })
      if (command.workflow === 'mcp') {
        const root = state.workspace
        if (!root) throw new Error('请先打开一个文件夹作为工作区')
        // 复用实际的工作区授权。插件只接收启动参数，访问权限仍由 MCP 服务逐次检查。
        const bridge = await invoke<LocalMcp>('mcp_local', { root })
        if (!bridge.allowed) throw new Error('请先在 MCP 侧栏授权当前工作区')
        const configuration = await run(bridge.command)
        if (state.workspace !== root) throw new Error('工作区已切换，请重新生成配置')
        if (await copyTextToClipboard(configuration)) update('已复制 MCP 配置')
        else await choose(command.label, configuration, [{ label: '关闭', value: 'close', autofocus: true }])
        break
      }
      if (state.presentation.readonly) throw new Error('请先关闭只读模式')
      if (writing.pending || writing.view.pending) throw new Error('请先处理当前修改建议或等待生成结束')
      if (command.workflow) {
        runningPluginTools = true
        try {
          if (command.workflow === 'files') {
            const paths = await open({ multiple: true, filters: [markdownFilter], defaultPath: state.workspace ?? undefined })
            if (paths?.length) await formatFiles(paths, run)
          } else await organizeImages(run)
        } finally {
          runningPluginTools = false
        }
        break
      }
      const source = text()
      const range = action.scope === 'selection' ? interval(editor.getSelection()) : { from: 0, to: source.length }
      if (range.from === range.to) throw new Error('请先选中文字，或把处理范围切换为当前全文')
      const target = bind(documentId, revision, source, range)
      const replacement = await run(target.text)
      if (writing.pending || writing.view.pending) throw new Error('请先处理当前修改建议，再运行插件')
      if (!relocate(target, documentId, revision, text())) throw new Error('原文位置已变化，请重新运行插件')
      const item = suggestion('plugin', command.label, target, replacement)
      if (item.view.hunks) writing.review(item)
      else update('插件处理结果与原文一致')
      break
    }
    case 'suggestion-apply': {
      if (state.presentation.readonly) throw new Error('请先关闭只读模式')
      const item = writing.pending
      if (!item || item.view.id !== action.id || !action.hunks.length) break
      const location = relocate(item.binding, documentId, revision, text())
      if (!location) throw new Error('改稿位置已变化，请基于当前文档重新生成建议')
      const applied = chooseHunks(item.view.parts, action.hunks)
      const full = item.view.parts.filter(part => part.kind !== 'remove').map(part => part.text).join('')
      editor.replace(location.from, location.to, applied)
      const remaining = action.hunks.length < item.view.hunks
        ? suggestion(item.view.source, item.view.title, bind(documentId, revision, text(), { from: location.from, to: location.from + applied.length }), full, item.mcpId)
        : null
      if (remaining?.view.hunks) {
        writing.review(remaining)
        update(`已应用所选段落，剩余 ${remaining.view.hunks} 处待审阅`)
      } else {
        writing.review(null)
        if (writing.view.context && writing.view.context.scope !== 'files') writing.clearContext()
        if (item.mcpId) await protocol.resolve(item.mcpId)
        update('建议已应用，可撤销')
      }
      editor.focus()
      break
    }
    case 'suggestion-dismiss': {
      const item = writing.pending
      if (item?.view.id !== action.id) break
      writing.review(null)
      if (item.mcpId) await protocol.resolve(item.mcpId)
      break
    }
    case 'mcp-config':
      if (settings.mcp.some(server => server.id === action.server.id)) await protocol.disconnect(action.server.id)
      settings.mcp = [...settings.mcp.filter(server => server.id !== action.server.id), action.server]
      protocol.configure(settings.mcp)
      await persist()
      break
    case 'mcp-remove':
      await protocol.disconnect(action.id)
      settings.mcp = settings.mcp.filter(server => server.id !== action.id)
      protocol.configure(settings.mcp)
      await persist()
      break
    case 'mcp-connect': await protocol.connect(action.id); break
    case 'mcp-disconnect': await protocol.disconnect(action.id); break
    case 'mcp-call': await protocol.call(action.id, action.item, action.args); break
    case 'mcp-authorize':
      if (!state.workspace) throw new Error('请先打开工作区')
      await protocol.workspace(state.workspace, action.allow)
      await shareSelection()
      break
    case 'mcp-next': await reviewMcp(); break
  }
}

const typoraThemeId = (path: string) => 'typora:' + path
const themeName = (path: string) => path.split(/[/\\]/).pop()!.replace(/\.css$/i, '')

function syncThemeMenu() {
  // 本机主题先显示名称，使用后把同一入口绑定到已保存的离线主题。
  const local = new Map<string, Theme>()
  for (const path of typoraThemePaths) {
    const theme = themes.find(theme => theme.id === settings.typoraThemes[path])
      ?? { id: typoraThemeId(path), name: themeName(path), styles: [] }
    local.set(theme.id, theme)
  }
  shell.setThemes(themes, settings.theme, [...local.values()])
}

async function refreshTyporaThemes() {
  const paths = await invoke<string[]>('typora_theme_paths')
  if (paths.length !== typoraThemePaths.length || paths.some((path, index) => path !== typoraThemePaths[index])) {
    typoraThemePaths = paths
    syncThemeMenu()
  }
  return paths
}

async function loadTheme(path: string) {
  const result = await importTheme(path, themes)
  if (!themes.some(item => item.id === result.theme.id)) themes = [...themes, result.theme]
  return result
}

async function addThemes(paths: string[]) {
  const selectedAtStart = themeSelection
  const available = new Map<string, Theme>()
  const linked: [string, string][] = []
  const missing = new Set<string>()
  const failures: string[] = []
  update('正在导入主题')
  for (const path of paths) {
    try {
      const result = await loadTheme(path)
      const { theme } = result
      available.set(theme.id, theme)
      if (typoraThemePaths.includes(path)) linked.push([path, theme.id])
      for (const file of result.missing) missing.add(file)
    } catch (error) {
      failures.push(path.split(/[/\\]/).pop() + ' ' + reason(error))
    }
  }
  if (!available.size) throw new Error('主题导入失败，' + failures[0])
  const single = paths.length === 1 && selectedAtStart === themeSelection ? available.values().next().value : undefined
  if (single) settings.theme = single.id
  if (linked.length) settings.typoraThemes = { ...settings.typoraThemes, ...Object.fromEntries(linked) }
  syncThemeMenu()
  if (single || linked.length) await persist()
  const success = single ? '已使用主题 ' + single.name : `已有 ${available.size} 套主题可用，可从「视图 → 文档主题」切换`
  update(success + (missing.size ? '，缺少资源 ' + [...missing].join('、') : '')
    + (failures.length ? '，导入失败 ' + failures.join('、') : ''))
}

async function migrateTyporaPreferences() {
  const paths = await refreshTyporaThemes().catch(() => [])
  let configurationPath: string | null = null
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches
  for (;;) {
    let changes: ReturnType<typeof readTyporaProfiles> | undefined
    let loadError = ''
    try { changes = readTyporaProfiles(await native.typoraProfiles(configurationPath), systemDark) }
    catch (error) { loadError = reason(error) }
    const selected = changes?.theme ? typoraThemeKey(changes.theme) : ''
    const themePath = selected ? paths.find(path => typoraThemeKey(themeName(path)) === selected) : undefined
    const theme = selected ? themes.find(theme => theme.id === settings.typoraThemes[themePath ?? '']
      || (!themePath && typoraThemeKey(theme.name) === selected)) : undefined
    const rows: string[] = []
    const notes: string[] = []
    if (changes?.theme) {
      if (theme || themePath) rows.push('主题 · ' + changes.theme)
      else notes.push('找不到主题 ' + changes.theme + ' 的样式，可从「视图 → 文档主题」导入 CSS。')
    }
    if (changes?.upload) rows.push('图床 · ' + (changes.upload.service === 'picgo' ? 'PicGo / PicList' : new URL(changes.upload.endpoint).host))
    if (changes?.unsupportedUpload) notes.push('原图床工具需要单独配置。支持 PicGo、PicList 和 HTTP 上传接口。')
    const shortcutCount = Object.keys(changes?.shortcuts ?? {}).length
    if (shortcutCount) rows.push(`快捷键 · ${shortcutCount} 项，冲突项保留墨笺当前配置`)
    if (changes?.unsupportedShortcuts) notes.push(`${changes.unsupportedShortcuts} 个快捷键缺少对应命令或键位。`)
    if (changes?.sidebar) rows.push('侧栏 · ' + ({ files: '文件', outline: '大纲', search: '检索' }[changes.sidebar]))
    if (changes?.autosave !== undefined) rows.push('自动保存 · ' + (changes.autosave ? '开启' : '关闭'))
    if (changes?.autosaveDelay !== undefined) rows.push(`自动保存等待 · ${changes.autosaveDelay / 60_000} 分钟`)
    if (changes?.spellcheck !== undefined) rows.push('拼写检查 · ' + (changes.spellcheck ? '开启' : '关闭'))
    if (changes?.matchCase !== undefined || changes?.wholeWord !== undefined) rows.push('查找 · 大小写和全词匹配偏好')
    const choices = [{ value: 'cancel', label: '取消' }, { value: 'file', label: '选择配置文件…' }]
    const action = await choose('导入 Typora 配置', [...(rows.length ? rows : [loadError || '本机配置中没有可导入的项目。']), ...notes].join('\n'),
      rows.length ? [...choices, { value: 'apply', label: '导入配置', primary: true }] : choices)
    if (action === 'file') {
      configurationPath = await open({ filters: [{ name: 'Typora 配置', extensions: ['plist', 'json', 'jsonc'] }] })
      if (!configurationPath) return
      continue
    }
    if (action !== 'apply' || !changes) return

    const loadedTheme = !theme && themePath ? (await loadTheme(themePath)).theme : theme
    const previous = settings
    settings = { ...settings,
      theme: loadedTheme?.id ?? settings.theme,
      typoraThemes: loadedTheme && themePath ? { ...settings.typoraThemes, [themePath]: loadedTheme.id } : settings.typoraThemes,
      uploadService: changes.upload?.service ?? settings.uploadService,
      uploadEndpoint: changes.upload?.endpoint ?? settings.uploadEndpoint,
      autosave: changes.autosave ?? settings.autosave,
      autosaveDelay: changes.autosaveDelay ?? settings.autosaveDelay,
      spellcheck: changes.spellcheck ?? settings.spellcheck,
      sidebarTab: changes.sidebar ?? settings.sidebarTab,
      findOptions: {
        matchCase: changes.matchCase ?? settings.findOptions.matchCase,
        wholeWord: changes.wholeWord ?? settings.findOptions.wholeWord,
      },
    }
    try { await persist() } catch (error) { settings = previous; throw error }
    syncThemeMenu()
    applyTypingPreferences()
    scheduleAutosave()
    const shortcuts = shell.importShortcutBindings(changes.shortcuts)
    update('已导入 Typora 配置' + (shortcuts.applied ? `，应用 ${shortcuts.applied} 个快捷键` : '')
      + (shortcuts.conflicts ? `，跳过 ${shortcuts.conflicts} 个冲突快捷键` : ''))
    return
  }
}

function applyTypingPreferences() {
  state.autosave = settings.autosave
  state.remoteImages = settings.remoteImages
  state.documentWidth = settings.documentWidth
  state.presentation.spellcheck = settings.spellcheck
  editor.setPresentation(state.presentation)
  shell.setFindOptions(settings.findOptions)
  if (settings.sidebarTab) shell.setSidebarTab(settings.sidebarTab)
}

async function shareSelection() {
  const path = state.path
  const root = state.workspace
  if (!path || !root) return protocol.current(null)
  const selection = editor.getSelection()
  const range = interval(selection)
  await protocol.current({ path, ...selection, text: text().slice(range.from, range.to) })
}

async function monitor() {
  if (checking || !loaded || detaching) return
  checking = true
  try {
    await loadWindowRequest()
    const openFile = file
    const focused = document.hasFocus()
    if (focused && openFile && !saving && !switching && diskConflict === undefined) {
      const version = await native.version(openFile.path)
      if (!saving && openFile === file && version !== openFile.version) {
        if (state.dirty || version === null) {
          diskConflict = version
          update('磁盘文件有变化，保存时可处理冲突')
        } else {
          const stamp = revision
          const latest = await native.read(openFile.path)
          if (stamp === revision && openFile === file) {
            const caret = Math.min(editor.getSelection().head, latest.text.length)
            setDocument(latest)
            editor.select({ anchor: caret, head: caret }, false)
            update('已载入磁盘上的更新')
          }
        }
      }
    }
    // 窗口恢复焦点时立即检查，避免后台窗口不断重读长文件和覆盖 MCP 选区。
    if (focused) {
      if (protocol.view.workspaceAllowed) await shareSelection()
      await protocol.check()
    }
  } catch (error) {
    update(reason(error))
  } finally {
    checking = false
  }
}

async function restoreDesktop(recovery: Recovery | null, keepActive = false) {
  const draftEntries = recovery ? [recovery, ...(recovery.others ?? [])] : []
  const session = settings.restoreSession && getCurrentWebviewWindow().label === 'main' ? settings.desktopSession : null
  if (!recovery && !session) return
  const directTab = keepActive ? activeTab : undefined
  restoringSession = true
  let missing = 0
  try {
    if (session?.workspace) await setWorkspace(session.workspace).catch(() => { missing++ })
    for (const entry of session?.tabs ?? []) {
      if (entry.path === state.path || draftEntries.some(draft => draft.path === entry.path)) continue
      try {
        if (!await openPath(entry.path)) continue
        state.mode = entry.mode
        editor.setMode(entry.mode)
        editor.restorePosition(entry.position)
      } catch { missing++ }
    }
    if (directTab !== undefined) {
      if (activeTab !== directTab && inactiveTabs.has(directTab)) await activateTab(directTab)
    } else if (session?.active) {
      const id = [...inactiveTabs].find(([, tab]) => tab.path === session.active)?.[0]
      if (id !== undefined) await activateTab(id)
    }
    if (recovery) {
      const base = recovery.path ? await native.read(recovery.path).catch(() => null) : null
      const unchanged = draftEntries.length === 1 && base?.text === recovery.text && base.bom === recovery.bom
      const option = unchanged ? 'recover' : await choose('恢复未保存文档', draftEntries.length === 1
        ? '恢复上次退出时保留的“' + recovery.title + '”。'
        : `恢复上次退出时保留的 ${draftEntries.length} 份未保存文档。`, [
        { value: 'discard', label: '放弃草稿' }, { value: 'recover', label: '恢复草稿', primary: true, autofocus: true },
      ])
      if (option !== 'discard' || !await confirmDiscard(draftEntries.length === 1 ? recovery.title : `${draftEntries.length} 份文档`)) {
        const start = activeTab
        for (const [index, draft] of draftEntries.entries()) {
          const snapshot = index === 0 ? base : draft.path ? await native.read(draft.path).catch(() => null) : null
          captureTab()
          activeTab = ++nextTab
          setDocument(snapshot, snapshot?.text === draft.text && snapshot.bom === draft.bom ? null : { ...draft, others: undefined })
        }
        if (draftEntries.length > 1) await activateTab(nextTab - draftEntries.length + 1)
        if (!inactiveTabs.get(start)?.path && !inactiveTabs.get(start)?.draft) inactiveTabs.delete(start)
      }
    }
  } finally { restoringSession = false }
  await checkpoint()
  if (missing) update(`有 ${missing} 个文件或文件夹无法恢复，请重新打开`)
}

let firstFrame: Promise<void> | undefined
function revealWindow() {
  // 隐藏窗口的 rAF 可能暂停。首帧与超时共用一次交接，先接完早期输入再恢复其他标签。
  return firstFrame ??= new Promise<void>(resolve => {
    void document.documentElement.offsetHeight
    const timer = window.setTimeout(resolve, 32)
    window.requestAnimationFrame(() => { window.clearTimeout(timer); resolve() })
  }).then(async () => {
    const draft = await invoke<Recovery | null>('document_window_ready')
    if (!draft) return
    if (draft.path === state.path && draft.baseVersion === (file?.version ?? null) && !state.dirty) {
      // 作为一次可撤销的编辑接入正常保存、冲突检测和草稿流程，不重置磁盘基线。
      editor.replace(0, text().length, draft.text)
      editor.select({ anchor: draft.anchor, head: draft.head })
    } else {
      captureTab()
      activeTab = ++nextTab
      setDocument(null, { ...draft, path: null, baseVersion: null })
      update('打开的文件已变化，启动时的输入已保留为独立草稿')
    }
    editor.focus()
    await checkpoint()
  }).catch(error => update(reason(error)))
}

async function startup(openListenerReady: Promise<unknown>) {
  const revealFallback = macTitlebar ? undefined : window.setTimeout(revealWindow, 350)
  try {
    // 预热净化器并与首屏必需的偏好、恢复草稿、预读文件请求并行，避免直接打开文件被无关模块串行阻塞。
    warmRenderer()
    const themesPromise = invoke<Theme[]>('theme_list').catch(error => {
      update(reason(error))
      return [] as Theme[]
    })
    const [preferences, recovery, initialRequest] = await Promise.all([
      native.preferences(),
      native.recover(),
      invoke<WindowOpenRequest | { tab: DetachedTab } | null>('document_window_request'),
    ])
    settings = { ...defaults, ...preferences }
    shell.setSidebarWidths({ left: settings.leftSidebarWidth, right: settings.rightSidebarWidth })
    state.animations = settings.animations
    settings.aiPrompts = normalizePrompts(settings.aiPrompts)
    savedPreferences = structuredClone(settings)
    writing.setPrompts(settings.aiPrompts)
    writing.setSkills(settings.aiSkills)
    writing.setAgentApprovalMode(settings.aiAgentApprovalMode)
    state.workspaceFilter = { hidden: settings.hidden, all: settings.allFiles, glob: settings.fileGlob }
    const needsImportedTheme = settings.theme !== 'default' && !builtinThemes.some(theme => theme.id === settings.theme)
    if (needsImportedTheme) {
      themes = [...builtinThemes, ...(await themesPromise)]
    } else {
      themes = [...builtinThemes]
      void themesPromise.then(imported => {
        if (!imported.length) return
        themes = [...builtinThemes, ...imported]
        syncThemeMenu()
      })
    }
    if (settings.zoom !== 1) {
      void getCurrentWebview().setZoom(settings.zoom).catch(() => {})
      if (macTitlebar) document.documentElement.style.setProperty('--yy-titlebar-zoom', String(settings.zoom))
    }
    syncThemeMenu()
    protocol.configure(settings.mcp)
    applyTypingPreferences()
    update()
    // macOS 直开文件必须先建立编辑基线，不能按定时器提前取走原生输入。
    if (!initialRequest) await revealWindow()

    // AI 会话、插件清单、Typora 主题扫描与标题栏材质在后台异步完成，不阻挡目标文件首屏展示。
    void refreshTyporaThemes().catch(() => {})
    void writing.load().catch(error => update(reason(error)))
    void invoke<PluginInfo[]>('plugin_list').then(setPlugins).catch(error => update(reason(error)))
    if (macTitlebar) {
      void applyTitlebar(settings.titlebarMaterial === 'frosted' ? 'frosted' : 'liquid')
        .catch(error => update(reason(error)))
    }

    const hasSession = Boolean(settings.restoreSession && getCurrentWebviewWindow().label === 'main' && settings.desktopSession)
    let openedDirect = false
    if (initialRequest && 'tab' in initialRequest) {
      const { tab } = initialRequest
      try {
        setDocument(tab.file, tab.recovery, tab)
        // 新窗口拥有独立的恢复文件。写入成功后才允许原窗口删除自己的草稿。
        if (tab.draft) await native.checkpoint(tab.draft)
      } catch (error) {
        await invoke('document_tab_received', { error: '移动失败，原标签页已保留：' + reason(error) })
        return
      }
      await invoke('document_tab_received')
      scheduleAutosave()
      await revealWindow()
    } else if (initialRequest) {
      // 尚未恢复旧会话前禁止覆写 desktopSession，避免先打开直达文件把原会话标签清掉。
      if (hasSession) restoringSession = true
      try {
        openedDirect = await loadPath(initialRequest.path, initialRequest.line, false, initialRequest.file)
      } finally {
        restoringSession = false
        await syncWindow()
        await revealWindow()
      }
    }
    if (recovery || hasSession) await restoreDesktop(recovery, openedDirect || state.dirty)
    await openListenerReady
    loaded = true
    // 监听生效后再拉取一次，接住初始查询之后、监听挂载之前到达的 Finder 打开事件。
    await loadWindowRequest()
    if (getCurrentWebviewWindow().label === 'main') void showAutomaticUpdate(findAppUpdate, updatePreferences)
  } catch (error) {
    loaded = true
    update(reason(error))
  } finally {
    window.clearTimeout(revealFallback)
    await revealWindow()
  }
  if (__INKLETTER_QA__) {
    void import('./qa').then(({ runNativeQa }) => runNativeQa({
      editor, state, action: dispatch, openPath, setWorkspace, addTheme: path => addThemes([path]), installPlugin, formatFiles, exportTo,
      saveFile, checkpoint, text, writing, protocol, monitor, shareSelection, setDocument,
    }))
  }
  window.setInterval(() => { void monitor() }, 1_650)
  window.addEventListener('focus', () => {
    void monitor()
    if (loaded) {
      void refreshTyporaThemes().catch(() => {})
      void invoke<PluginInfo[]>('plugin_list').then(setPlugins).catch(() => {})
    }
    if (state.workspace) void refreshTree().catch(error => update(reason(error)))
  })
  const currentWindow = getCurrentWindow()
  void currentWindow.onCloseRequested(event => {
    if (exits) return
    event.preventDefault()
    if (detaching) { void invoke('document_quit_cancel'); return }
    if (confirmingClose) return
    confirmingClose = true
    void canCloseWindow().then(async allowed => {
      if (!allowed) { await invoke('document_quit_cancel'); return }
      exits = true
      window.clearTimeout(checkpointTimer)
      await Promise.allSettled([
        recoveryQueue.then(writeSession).then(() => native.checkpoint(null)),
        currentWindow.isFocused().then(focused => focused ? protocol.current(null) : undefined),
      ])
      await currentWindow.destroy()
    }).catch(error => {
      exits = false
      void invoke('document_quit_cancel').catch(() => {})
      update(reason(error))
    }).finally(() => { confirmingClose = false })
  }).catch(error => update(reason(error)))
  void getCurrentWebview().onDragDropEvent(event => {
    if (event.payload.type !== 'drop') return
    const { paths, position } = event.payload
    const scale = window.devicePixelRatio * (settings.zoom || 1)
    const target = document.elementFromPoint(position.x / scale, position.y / scale)
    if (paths.length && target?.closest('.yy-ai-pane')) {
      void act({ type: 'ai-attach', paths }).catch(error => update(reason(error)))
      return
    }
    if (paths.length && paths.every(path => /\.(png|jpe?g|gif|webp|svg|bmp|avif|tiff|heic|ico)$/i.test(path))) {
      void addImagePaths(paths).catch(error => update(reason(error)))
    } else if (paths.length) void openPaths(paths).catch(error => update(reason(error)))
  }).catch(error => update(reason(error)))
}

if (__INKLETTER_QA__) void import('./qa').then(({ prepareRecovery }) => prepareRecovery())
const openListenerReady = getCurrentWebviewWindow().listen('inkletter:document-open', () => {
  pendingWindowRequest = true
  if (loaded) void loadWindowRequest()?.catch(error => update(reason(error)))
}).catch(() => {})
if (macTitlebar) {
  void getCurrentWebviewWindow().listen<string>('inkletter:menu-action', ({ payload }) => {
    if (document.querySelector<HTMLElement>('#app')?.inert ||
      document.querySelector('dialog[open], .yy-modal-backdrop:not([hidden])')) return
    switch (payload) {
      case 'check-update': case 'about': case 'new': case 'open': case 'open-folder': case 'save': case 'save-as': case 'print':
        void act({ type: payload })
    }
  }).catch(error => update(reason(error)))
}
void startup(openListenerReady)
