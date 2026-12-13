import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { platform } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit, type Browser, type Locator, type Page } from 'playwright-core'
import { createServer, type ViteDevServer } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AiSettings, Theme } from '../src/contracts'

const useWebKit = process.env.INKLETTER_TEST_WEBKIT === '1'
const browserPath = process.env.INKLETTER_CHROME || (platform() === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : '/usr/bin/chromium')

const hasBrowser = existsSync(useWebKit ? webkit.executablePath() : browserPath)

function importedThemes() {
  const directory = process.env.INKLETTER_TEST_THEME_SNAPSHOTS
  return directory ? readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => JSON.parse(readFileSync(join(directory, entry.name, 'theme.json'), 'utf8')) as Theme) : []
}

describe.skipIf(!hasBrowser)('页屿桌面界面浏览器集成验证', () => {
  let server: ViteDevServer
  let browser: Browser
  let page: Page
  let baseUrl = ''

  beforeAll(async () => {
    server = await createServer({
      server: { host: '127.0.0.1', port: 0, strictPort: false },
      logLevel: 'silent',
    })
    await server.listen()
    const addr = server.httpServer?.address()
    const port = typeof addr === 'object' && addr ? addr.port : 1420
    baseUrl = `http://127.0.0.1:${port}`
    browser = useWebKit ? await webkit.launch() : await chromium.launch({ executablePath: browserPath, headless: true })
    page = await browser.newPage({ viewport: { width: 1360, height: 860 } })
    page.setDefaultTimeout(5000)
    await page.route(`${baseUrl}/__ui_harness__`, async route => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>',
      })
    })
  }, 30000)

  afterAll(async () => {
    await browser?.close()
    await server?.close()
  })

  async function mountTestHarness(macTitlebar = false, discover = false) {
    await page.goto(`${baseUrl}/__ui_harness__`, { waitUntil: 'domcontentloaded' })
    await page.evaluate(`(async () => {
      localStorage.clear()
      const { mountShell } = await import('/src/ui/index.ts')
      const { createEditor } = await import('/src/editor/index.ts')
      const { builtinThemes } = await import('/src/builtin-themes.ts')
      const root = document.getElementById('app')
      const actions = []
      const modelRequests = []
      const nativeThemes = []
      const nativeBackgrounds = []
      const imageReads = []
      const links = []
      const shell = mountShell(root, {
        macTitlebar: ${macTitlebar},
        getEditor: () => editor,
        async loadWorkspaceImage(root, path) {
          imageReads.push({ root, path })
          if (path.includes('missing')) throw new Error('找不到图片')
          return '/assets/app-icon.png'
        },
        listAiModels: ${discover} ? async request => {
          modelRequests.push(request)
          if (request.endpoint.includes('offline')) throw new Error('无法连接供应商')
          const alpha = { id: 'alpha-write', metadata: { displayName: 'Alpha 写作', contextTokens: 64000, outputTokens: 4096, reasoningEfforts: ['low', 'high'] } }
          return [alpha, { id: 'beta-code', metadata: {} }, alpha]
        } : undefined,
        onWindowAppearance(theme) { nativeThemes.push(theme) },
        onWindowBackground(color) { nativeBackgrounds.push(color) },
        dispatch(action) {
          actions.push(action)
          return window.__test?.dispatch?.(action)
        },
      })
      const editor = createEditor(shell.editorHost, {
        onChange() {},
        onSelectionChange() {},
        resolveImage: url => url.endsWith('diagram.png') ? '/assets/app-icon.png' : url,
        onOpenLink: url => links.push(url),
      })
      editor.setMarkdown('# 页屿测试文档\\n\\n第一段正文。\\n\\n## 二级标题\\n\\n第二段正文。\\n')
      window.__test = { shell, editor, actions, nativeThemes, nativeBackgrounds, builtinThemes, modelRequests, imageReads, links }
    })()`)
  }

  async function openViewSubmenu(name: '文档主题' | '协作侧栏' | '正文宽度') {
    await page.locator('[data-menu="view"]').click()
    await page.locator('.yy-menu-popover').getByRole('menuitem', { name, exact: true }).click()
    return page.locator('.yy-submenu-panel')
  }

  async function toggleMcp() {
    const submenu = await openViewSubmenu('协作侧栏')
    await submenu.getByRole('menuitemcheckbox', { name: /^MCP 工具与连接/ }).click()
  }

  it('隐藏标题标记的光标节点与标题共用一行，源码中的空行照常保留', async () => {
    await mountTestHarness()
    const first = await page.evaluate<{ gaps: number[]; originalBlank: boolean; unchanged: boolean }>(`(async () => {
      const editor = window.__test.editor
      const text = '# 首行标题\\n\\n第二段正文。\\n\\n## 后续标题'
      editor.setMarkdown(text)
      editor.select({ anchor: 2, head: 2 })
      editor.focus()
      await new Promise(resolve => requestAnimationFrame(resolve))
      const gaps = [...document.querySelectorAll('#write .cm-line :is(h1,h2)')].map(heading =>
        heading.getBoundingClientRect().top - heading.parentElement.getBoundingClientRect().top)
      editor.setMarkdown('\\n' + text)
      await new Promise(resolve => requestAnimationFrame(resolve))
      const originalBlank = document.querySelector('#write .cm-line')?.textContent === ''
      editor.setMode('source')
      return { gaps, originalBlank, unchanged: editor.getMarkdown() === '\\n' + text }
    })()`)
    expect(first.gaps).toHaveLength(2)
    expect(first.gaps.every(gap => Math.abs(gap) <= 1)).toBe(true)
    expect(first.originalBlank).toBe(true)
    expect(first.unchanged).toBe(true)
  }, 15_000)

  it('实时目录和独立的 Markdown 标记行不会挤出空白行', async () => {
    await mountTestHarness()
    const text = ['[TOC]', '', '一级标题', '===', '', '```js', 'let value = 1;', '```', '', '末段'].join('\n')
    const caret = text.indexOf('value')
    await page.evaluate(({ text, caret }) => {
      const { editor } = (window as any).__test
      editor.setMarkdown(text)
      editor.select({ anchor: caret, head: caret })
    }, { text, caret })
    const toc = page.locator('#write .live-toc')
    await toc.getByText('一级标题', { exact: true }).waitFor()
    const tocGaps = await toc.evaluate(nav => {
      const r = nav.getBoundingClientRect()
      const line = nav.parentElement!.getBoundingClientRect()
      const css = getComputedStyle(nav)
      return [r.top - line.top - Number.parseFloat(css.marginTop), line.bottom - r.bottom - Number.parseFloat(css.marginBottom)]
    })
    expect(tocGaps.every(gap => Math.abs(gap) <= 1)).toBe(true)
    const hidden = page.locator('#write .cm-line.live-markup-only')
    expect(await hidden.allTextContents()).toEqual(['===', '```js', '```'])
    expect(await hidden.evaluateAll(lines => lines.every(line => line.getBoundingClientRect().height === 0))).toBe(true)
    await page.evaluate(anchor => (window as any).__test.editor.select({ anchor, head: anchor }), text.indexOf('===') + 1)
    await page.locator('#write .cm-line:not(.live-markup-only)').getByText('===', { exact: true }).waitFor()
    expect(await page.evaluate('window.__test.editor.getMarkdown()')).toBe(text)
  }, 15_000)

  it('正文宽度档位随视图菜单生效，窄窗口下以可用空间为上限', async () => {
    await mountTestHarness()
    await page.setViewportSize({ width: 1740, height: 840 })
    try {
      await page.evaluate(`window.__test.dispatch = action => {
        if (action.type === 'document-width') window.__test.shell.setState({
          title: '宽度.md', path: null, dirty: false, mode: 'live', detail: '', words: 0,
          characters: 0, line: 1, column: 1, workspace: null, autosave: false, presentation: {},
          documentWidth: action.width,
        })
      }`)
      const width = async () => (await page.locator('#write').boundingBox())!.width
      const standard = await width()
      const choose = async (label: string) => (await openViewSubmenu('正文宽度')).getByRole('menuitemcheckbox', { name: label, exact: true }).click()
      await choose('宽')
      const wide = await width()
      await choose('超宽')
      const extra = await width()
      await choose('铺满')
      expect(standard).toBeLessThan(wide)
      expect(wide).toBeLessThan(extra)
      expect(extra).toBeLessThan(await width())
      await page.setViewportSize({ width: 640, height: 760 })
      // 在同一帧读取正文和容器，避免 ResizeObserver 调整侧栏时比较两个不同的布局。
      await expect.poll(() => page.locator('#write').evaluate(node =>
        node.getBoundingClientRect().width <= node.closest('.yy-paper')!.getBoundingClientRect().width)).toBe(true)
      await choose('主题默认')
      await page.setViewportSize({ width: 1740, height: 840 })
      expect(await width()).toBe(standard)
      expect(await page.evaluate('window.__test.editor.getMarkdown()')).toContain('第一段正文。')
    } finally { await page.setViewportSize({ width: 1360, height: 860 }) }
  }, 15_000)

  it('自动更新开关仅在启用时检查，发现新版本后仍需点击安装', async () => {
    await mountTestHarness()
    await page.evaluate(`(async () => {
      const { mockIPC } = await import('/node_modules/@tauri-apps/api/mocks.js')
      mockIPC(command => command === 'plugin:app|version' ? '0.2.23' : null)
      const { showUpdate, showAutomaticUpdate } = await import('/src/ui/update-dialog.ts')
      const qa = window.__updateQa = { enabled: false, calls: [], release: false, installed: 0 }
      const check = async source => {
        qa.calls.push(source)
        return qa.release ? { version: '0.3.0', notes: '', kind: 'install', apply: async () => { qa.installed++ } } : null
      }
      const prefs = { enabled: () => qa.enabled, save: async enabled => { qa.enabled = enabled } }
      qa.manual = () => showUpdate(check, undefined, prefs)
      qa.startup = () => showAutomaticUpdate(check, prefs)
      await qa.startup()
      qa.manual()
    })()`)
    const dialog = page.getByRole('dialog', { name: '软件更新' })
    await dialog.getByText('已是最新版本').waitFor()
    const option = dialog.getByRole('checkbox', { name: '启动时自动检查更新' })
    expect(await option.isChecked()).toBe(false)
    expect(await page.evaluate('window.__updateQa.calls.length')).toBe(1)
    await option.check()
    await dialog.getByRole('button', { name: '关闭' }).click()
    await page.evaluate('window.__updateQa.release = true; window.__updateQa.startup()')
    await dialog.getByText('发现新版本 0.3.0').waitFor()
    expect(await option.isChecked()).toBe(true)
    expect(await page.evaluate('window.__updateQa.calls.length')).toBe(2)
    expect(await page.evaluate('window.__updateQa.installed')).toBe(0)
    await option.uncheck()
    await dialog.getByRole('button', { name: '关闭' }).click()
    await page.evaluate('window.__updateQa.startup()')
    expect(await page.evaluate('window.__updateQa.calls.length')).toBe(2)
  }, 15_000)

  it('文本附件可续用，图片按模型能力校验，容量显示预估和实测', async () => {
    await mountTestHarness()
    await page.evaluate(`(async () => {
      const { mockIPC } = await import('/node_modules/@tauri-apps/api/mocks.js')
      const { Writing } = await import('/src/ai.ts')
      const { clipboardImages } = await import('/src/ai-attachments.ts')
      const provider = {
        id: 'fixture', name: '附件测试', endpoint: 'https://example.test', protocol: 'chat', hasKey: false,
        models: ['text', 'vision'], modelOptions: {
          text: { detected: { inputModalities: ['text'], contextTokens: 16000, outputTokens: 2000 } },
          vision: { detected: { inputModalities: ['text', 'image/png'], contextTokens: 16000, outputTokens: 2000 } },
        },
      }
      let active = { providerId: provider.id, model: 'text' }
      const requests = window.__attachmentRequests = []
      mockIPC(async (command, data) => {
        if (command === 'ai_settings') return { providers: [provider], active }
        if (command === 'ai_model_select') { active = data.selection; return { providers: [provider], active } }
        if (command !== 'ai_stream') return null
        requests.push(structuredClone(data.messages))
        const send = item => window.__TAURI_INTERNALS__.runCallback(data.event.id, item)
        send({ index: 0, message: { kind: 'delta', text: '已读取附件。' } })
        send({ index: 1, message: { kind: 'done', usage: { cachedTokens: 128, inputTokens: 540 } } })
        send({ index: 2, end: true })
      })
      const { shell, editor } = window.__test
      const writing = new Writing(view => shell.setAI(view))
      window.__test.dispatch = async action => {
        if (action.type === 'ai-model-select') return writing.configure(action)
        if (action.type === 'ai-send') return writing.send(action.intent, action.prompt, editor, 1, 1)
        if (action.type === 'ai-attachment-remove') return writing.removeAttachment(action.id)
        if (action.type === 'ai-attach') {
          const files = action.images ? await clipboardImages(action.images)
            : [{ kind: 'text', name: '记录.txt', text: '合成的验收记录' }]
          return writing.addAttachments(files, writing.view.conversations?.active)
        }
      }
      window.__pasteImage = async () => {
        const canvas = document.createElement('canvas')
        const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
        const clipboardData = new DataTransfer()
        clipboardData.items.add(new File([png], '截图.png', { type: 'image/png' }))
        document.querySelector('.yy-ai-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }))
      }
      await writing.load()
    })()`)
    await page.locator('[data-toggle="ai"]').click()
    await page.getByRole('button', { name: '添加文件或图片' }).click()
    await page.locator('.yy-ai-attachment summary').getByText('记录.txt').click()
    await page.getByLabel('记录.txt 预览').getByText('合成的验收记录').waitFor()
    await page.evaluate('window.__pasteImage()')
    await page.locator('.yy-ai-error').getByText('当前模型不支持图片输入。', { exact: false }).waitFor()
    await page.getByRole('combobox', { name: '切换模型' }).click()
    await page.getByRole('option', { name: /^vision/ }).click()
    await page.evaluate('window.__pasteImage()')
    await page.locator('.yy-ai-attachment summary').getByText('截图.png').waitFor()
    const composer = page.getByLabel('AI 指令输入')
    for (const prompt of ['读附件', '再核对一次']) {
      await composer.fill(prompt)
      await page.getByRole('button', { name: '发送', exact: true }).click()
      await expect.poll(() => page.locator('.yy-ai-cache').count()).toBe(prompt === '读附件' ? 1 : 2)
    }
    const requests = await page.evaluate('window.__attachmentRequests') as Array<Array<{ text: string; files?: { mediaType: string }[] }>>
    expect(requests[1].slice(0, requests[0].length)).toEqual(requests[0])
    expect(requests[0].find(item => item.files)?.files?.[0].mediaType).toBe('image/png')
    await page.getByLabel('上下文窗口', { exact: true }).click()
    await page.getByText('最近请求实测输入 540 Token').waitFor()
    await page.getByText('模型总窗口 16,000 Token').waitFor()
    await page.getByRole('button', { name: '移除 截图.png' }).click()
    expect(await page.locator('.yy-ai-attachment img').count()).toBe(0)
  }, 15_000)

  async function controlColors(control: Locator) {
    return control.evaluate(element => {
      // 先应用当前悬停或按下选择器，再读取过渡完成后的颜色。
      void getComputedStyle(element).backgroundColor
      for (const animation of element.getAnimations()) {
        if (animation instanceof CSSTransition) animation.finish()
      }
      const context = (window as unknown as Record<string, any>).__test.contrastPixel as CanvasRenderingContext2D
      const read = (color: string) => {
        context.clearRect(0, 0, 1, 1)
        context.fillStyle = 'transparent'
        context.fillStyle = color
        context.fillRect(0, 0, 1, 1)
        return Array.from(context.getImageData(0, 0, 1, 1).data)
      }
      const layers: number[][] = []
      for (let node: Element | null = element; node; node = node.parentElement) {
        const color = read(getComputedStyle(node).backgroundColor)
        layers.unshift(color)
        if (color[3] === 255) break
      }
      const blend = (background: number[], color: number[]) => {
        const alpha = color[3] / 255
        return background.map((channel, index) => channel * (1 - alpha) + color[index] * alpha)
      }
      const background = layers.reduce(blend, [255, 255, 255])
      const style = getComputedStyle(element)
      const foreground = blend(background, read(style.color))
      const luminance = (channels: number[]) => {
        const [red, green, blue] = channels.map(channel => {
          const normalized = channel / 255
          return normalized <= .04045 ? normalized / 12.92 : ((normalized + .055) / 1.055) ** 2.4
        })
        return .2126 * red + .7152 * green + .0722 * blue
      }
      const luminances = [luminance(foreground) + .05, luminance(background) + .05]
      return { contrast: Math.max(...luminances) / Math.min(...luminances), background: background.join(','), active: element.matches(':active') }
    })
  }

  it('各主题的恢复按钮、菜单、侧栏和协作控件在悬停及按下时可读', async () => {
    await mountTestHarness(true)
    const imported = importedThemes()
    const themes = await page.evaluate(extra => {
      const test = (window as unknown as Record<string, any>).__test
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1
      test.contrastPixel = canvas.getContext('2d', { willReadFrequently: true })
      test.interactionThemes = [...test.builtinThemes as Theme[], ...extra]
      return (test.interactionThemes as Theme[]).map(({ id, name }) => ({ id, name }))
    }, imported)
    let lowestContrast = Number.POSITIVE_INFINITY
    const samples = [
      { id: 'default', name: '默认浅色', scheme: 'light' as const },
      { id: 'default', name: '默认深色', scheme: 'dark' as const },
      ...themes.map(theme => ({ id: theme.id, name: theme.name, scheme: 'light' as const })),
    ]
    await page.evaluate(() => {
      const { shell } = (window as unknown as Record<string, any>).__test
      const path = '/ws/交互检查.md'
      shell.setState({ title: '交互检查.md', path, mode: 'live', workspace: '/ws', autosave: true,
        presentation: { focus: false, typewriter: false, spellcheck: false, readonly: false } })
      shell.setWorkspace([{ path, name: '交互检查.md' }])
    })
    for (const sample of samples) {
      await page.emulateMedia({ colorScheme: sample.scheme })
      await page.evaluate(id => {
        const test = (window as unknown as Record<string, any>).__test
        test.shell.setThemes(test.interactionThemes, id)
      }, sample.id)

      const inspect = async (control: Locator, name: string) => {
        const normal = await controlColors(control)
        await control.hover()
        const hover = await controlColors(control)
        await page.mouse.down()
        const pressed = await controlColors(control)
        await page.mouse.move(2, 850)
        await page.mouse.up()
        expect.soft(pressed.active, `${sample.name} ${name} 按下态`).toBe(true)
        for (const [state, colors] of [['默认或选中', normal], ['悬停', hover], ['按下', pressed]] as const) {
          lowestContrast = Math.min(lowestContrast, colors.contrast)
          expect.soft(colors.contrast, `${sample.name} ${name} ${state}`).toBeGreaterThanOrEqual(4.5)
        }
        expect.soft(hover.background, `${sample.name} ${name} 悬停反馈`).not.toBe(normal.background)
        expect.soft(pressed.background, `${sample.name} ${name} 按下反馈`).not.toBe(hover.background)
      }

      await page.evaluate(`(async () => {
        const { choose } = await import('/src/dialogs.ts')
        window.__test.recovery = choose('恢复未保存文档', '恢复上次保留的文档。', [
          { label: '放弃草稿', value: 'discard' }, { label: '恢复草稿', value: 'recover', primary: true, autofocus: true }
        ])
      })()`)
      const recovery = page.getByRole('button', { name: '恢复草稿' })
      expect(await recovery.evaluate(element => element === document.activeElement)).toBe(true)
      await inspect(recovery, '恢复草稿')
      await inspect(page.getByRole('button', { name: '放弃草稿' }), '放弃草稿')
      await recovery.click()
      expect(await page.evaluate(() => (window as unknown as Record<string, any>).__test.recovery)).toBe('recover')

      await inspect(page.locator('.yy-doc-title-btn'), '文档标题')
      await inspect(page.locator('[data-mode-btn="live"]'), '当前编辑模式')
      await inspect(page.locator('[data-left-tab="files"]'), '选中文件侧栏')
      await inspect(page.locator('.yy-tree-row.is-active .yy-tree-main'), '当前文件')
      await inspect(page.locator('[data-status-toggle="autosave"]'), '自动保存')
      const file = page.locator('[data-menu="file"]')
      await inspect(file, '文件菜单入口')
      await file.click()
      const popover = page.locator('.yy-menu-popover')
      await inspect(popover.getByRole('menuitemcheckbox', { name: '自动保存' }), '已勾选菜单项')
      await popover.getByRole('menuitem', { name: '导出为' }).hover()
      await inspect(page.locator('.yy-submenu-panel').getByRole('menuitem', { name: 'PDF 文档' }), '二级菜单项')
      await page.mouse.click(760, 800)

      const ai = page.locator('[data-toggle="ai"]')
      await ai.click()
      await page.mouse.move(2, 850)
      await inspect(ai, '已展开的 AI 侧栏')
      await page.getByRole('textbox', { name: 'AI 指令输入' }).fill('交互样稿')
      await inspect(page.getByRole('button', { name: '发送', exact: true }), 'AI 发送')
      await inspect(page.getByRole('combobox', { name: '写作操作' }), '写作操作选择器')
      await page.getByRole('button', { name: '模型配置', exact: true }).click()
      await inspect(page.locator('.yy-ai-provider-choice[aria-pressed="true"]'), '选中的模型供应商')
      const apiProtocol = page.getByRole('combobox', { name: 'API 协议' })
      await inspect(apiProtocol, 'API 协议选择器')
      await apiProtocol.press('ArrowDown')
      await inspect(page.getByRole('option', { name: 'Chat Completions' }), '选中的 API 协议')
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await page.getByRole('button', { name: '默认提示词', exact: true }).click()
      await inspect(page.locator('.yy-ai-task-choice[aria-pressed="true"]'), '选中的提示词')
      await page.keyboard.press('Escape')
      await toggleMcp()
      await page.locator('[data-mcp-action="toggle-form"]').click()
      await inspect(page.locator('.yy-seg-mini-btn.is-active'), '选中的 MCP 连接方式')
      await page.locator('[data-mcp-action="toggle-form"]').click()
      await toggleMcp()
    }
    await page.emulateMedia({ colorScheme: 'light' })
    if (imported.length) {
      console.log(`已检查 ${samples.length} 套外观的悬停、按下和选中态，包含 ${imported.length} 套导入主题，最低对比度 ${lowestContrast.toFixed(2)}:1`)
    }
  }, 120_000)

  it('二级菜单向侧边展开，独立滚动并支持鼠标和键盘逐级返回', async () => {
    try {
      await page.setViewportSize({ width: 640, height: 360 })
      await mountTestHarness(true)
      const file = page.locator('[data-menu="file"]')
      const popover = page.locator('.yy-menu-popover')
      const submenu = page.locator('.yy-submenu-panel')
      const exportMenu = popover.getByRole('menuitem', { name: '导出为' })
      await file.click()
      const parentHeight = await popover.evaluate(element => element.scrollHeight)
      await exportMenu.hover()
      expect(await exportMenu.getAttribute('aria-expanded')).toBe('true')
      expect(await popover.evaluate(element => element.scrollHeight)).toBe(parentHeight)
      expect(await submenu.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true)
      const parent = (await popover.boundingBox())!
      const child = (await submenu.boundingBox())!
      expect(child.x).toBeGreaterThanOrEqual(parent.x + parent.width - 2)
      expect(child.y).toBeGreaterThanOrEqual(7)
      expect(child.y + child.height).toBeLessThanOrEqual(353)
      const row = (await exportMenu.boundingBox())!
      await page.mouse.move(child.x + 16, row.y + row.height / 2, { steps: 8 })
      await page.waitForTimeout(220)
      expect(await submenu.isVisible()).toBe(true)
      const parentScroll = await popover.evaluate(element => element.scrollTop)
      await page.mouse.wheel(0, 800)
      await expect.poll(() => submenu.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
      expect(await popover.evaluate(element => element.scrollTop)).toBe(parentScroll)
      await submenu.getByRole('menuitem', { name: 'CommonMark' }).click()
      expect(await submenu.isVisible()).toBe(false)
      expect(await page.evaluate(() => (window as unknown as Record<string, any>).__test.actions.at(-1))).toEqual({ type: 'export', format: 'commonmark' })

      for (let repeat = 0; repeat < 2; repeat++) {
        await file.focus()
        await page.keyboard.press('ArrowDown')
        await page.keyboard.press('ArrowDown')
        expect(await popover.getByRole('menuitem', { name: /^打开文件…/ }).evaluate(element => element === document.activeElement)).toBe(true)
        await exportMenu.focus()
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('ArrowDown')
        expect(await submenu.getByRole('menuitem', { name: '纯 HTML（无样式）' }).evaluate(element => element === document.activeElement)).toBe(true)
        await page.keyboard.press('ArrowLeft')
        expect(await exportMenu.evaluate(element => element === document.activeElement)).toBe(true)
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('Escape')
        expect(await submenu.isVisible()).toBe(false)
        expect(await popover.isVisible()).toBe(true)
        await page.keyboard.press('Escape')
        expect(await popover.isVisible()).toBe(false)
        expect(await file.evaluate(element => element === document.activeElement)).toBe(true)
      }

      await page.evaluate(() => document.documentElement.style.setProperty('--yy-titlebar-zoom', '0.8'))
      await page.locator('[data-menu="view"]').click()
      await popover.getByRole('menuitem', { name: '文档主题' }).hover()
      const view = (await popover.boundingBox())!
      const theme = (await submenu.boundingBox())!
      expect(theme.x).toBeGreaterThanOrEqual(7)
      expect(theme.x + theme.width).toBeLessThanOrEqual(view.x + 2)
    } finally {
      await page.setViewportSize({ width: 1360, height: 860 })
    }
  }, 30_000)

  it('默认主题用系统外观并可从导入主题切回', async () => {
    await mountTestHarness()
    await page.emulateMedia({ colorScheme: 'light' })
    await page.evaluate(() => (window as unknown as Record<string, any>).__test.shell.setThemes([
      { id: 'dark', name: '测试深色', styles: ['.document-theme { --bg-color: #181a20; --text-color: #e4e8ee; }'] },
    ], 'dark'))
    const paper = page.locator('.document-theme')
    expect(await paper.evaluate(element => getComputedStyle(element).backgroundColor)).toBe('rgb(24, 26, 32)')
    expect(await page.locator('html').getAttribute('data-inkletter-appearance')).toBe('dark')
    const scrollbar = () => paper.evaluate(element => ({
      width: getComputedStyle(element, '::-webkit-scrollbar').width,
      track: getComputedStyle(element, '::-webkit-scrollbar-track').backgroundColor,
      thumb: getComputedStyle(element, '::-webkit-scrollbar-thumb').backgroundColor,
    }))
    const darkBar = await scrollbar()
    expect(darkBar.width).toBe('8px')
    expect(darkBar.track).toBe('rgba(0, 0, 0, 0)')
    await page.locator('[data-toggle="ai"]').click()
    const chrome = await page.locator('.yy-shell').evaluate(element => {
      const fields = ['.yy-topbar', '.yy-left-panel', '.yy-right-panel', '.yy-statusbar']
      return fields.map(selector => {
        const style = getComputedStyle(element.querySelector(selector)!)
        return [style.backgroundColor, style.colorScheme]
      })
    })
    for (const [background, scheme] of chrome) {
      expect(background).not.toContain('255, 255, 255')
      expect(scheme).toBe('dark')
    }
    const themes = await openViewSubmenu('文档主题')
    await themes.getByRole('menuitemradio', { name: '默认', exact: true }).click()
    expect(await page.evaluate(() => (window as unknown as Record<string, any>).__test.actions.at(-1))).toEqual({ type: 'theme', id: 'default' })
    await page.evaluate(() => (window as unknown as Record<string, any>).__test.shell.setThemes([], 'default'))
    const lightBar = await scrollbar()
    expect(lightBar.thumb).not.toBe(darkBar.thumb)
    expect(lightBar.track).toBe(darkBar.track)
    expect(await page.evaluate(() => (window as unknown as Record<string, any>).__test.nativeThemes)).toEqual(['dark', null])
    expect(await page.evaluate('window.__test.nativeBackgrounds.slice(-2)')).toEqual([[24, 26, 32], [255, 255, 255]])
    expect(await page.locator('html').getAttribute('data-inkletter-appearance')).toBe('light')
    expect(await page.locator('.yy-left-panel').evaluate(element => getComputedStyle(element).backgroundColor)).toBe('rgb(255, 255, 255)')
    expect(await paper.evaluate(element => getComputedStyle(element).backgroundColor)).toBe('rgb(255, 255, 255)')
    expect(await paper.evaluate(element => getComputedStyle(element).color)).toBe('rgb(34, 34, 34)')
    const editorFont = paper.locator('.cm-scroller')
    expect(await editorFont.evaluate(element => getComputedStyle(element).fontFamily)).not.toContain('monospace')
    await page.evaluate(() => (window as unknown as Record<string, any>).__test.editor.setMode('source'))
    expect(await editorFont.evaluate(element => getComputedStyle(element).fontFamily)).toContain('monospace')
    await expect.poll(() => page.locator('.yy-seg-tab.is-active').first().evaluate(element => getComputedStyle(element).backgroundColor)).toBe('rgb(237, 237, 237)')
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect.poll(() => page.locator('html').getAttribute('data-inkletter-appearance')).toBe('dark')
    expect(await paper.evaluate(element => getComputedStyle(element).backgroundColor)).toBe('rgb(32, 32, 32)')
    await page.emulateMedia({ colorScheme: 'light' })
  })

  it('青瓷和松夜同步标题栏、工作区、AI、MCP 与弹窗的配色', async () => {
    await mountTestHarness(true)
    await page.emulateMedia({ colorScheme: 'light' })
    await page.evaluate(() => {
      const { shell } = (window as unknown as Record<string, any>).__test
      const path = '/ws/设计稿.md'
      shell.setState({ title: '设计稿.md', path, mode: 'live', workspace: '/ws', autosave: true,
        presentation: { focus: false, typewriter: false, spellcheck: false, readonly: false } })
      shell.setWorkspace([{ path, name: '设计稿.md' }])
    })

    const tint = async (selector: string, property = 'background-color') => {
      const color = await page.locator(selector).first().evaluate((element, propertyName) => {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 1
        const context = canvas.getContext('2d')!
        context.fillStyle = getComputedStyle(element).getPropertyValue(propertyName)
        context.fillRect(0, 0, 1, 1)
        return Array.from(context.getImageData(0, 0, 1, 1).data)
      }, property)
      const [red, green, blue, alpha] = color
      expect(green, selector).toBeGreaterThan(Math.max(red, blue))
      expect(alpha, selector).toBeGreaterThan(0)
      return color
    }

    for (const [id, colorScheme] of [['builtin-jade', 'light'], ['builtin-pine', 'dark']]) {
      await page.evaluate(id => {
        const { shell, builtinThemes } = (window as unknown as Record<string, any>).__test
        shell.setThemes(builtinThemes, id)
        shell.setTitlebar({ material: 'frosted' })
      }, id)
      expect(await page.locator('html').getAttribute('data-inkletter-appearance')).toBe(colorScheme)
      expect((await tint('.yy-topbar'))[3]).toBeLessThan(255)
      await page.evaluate(() => (window as unknown as Record<string, any>).__test.shell.setTitlebar({ material: 'liquid' }))
      expect((await tint('.yy-topbar'))[3]).toBeLessThan(255)
      await tint('.yy-left-panel')
      await tint('.yy-tree-row.is-active')
      await tint('.yy-tree-row.is-active .yy-tree-main', 'color')
      await tint('.yy-status-chip.is-active')
      await page.locator('[data-left-tab="search"]').click()
      await tint('.yy-search-form .yy-input')
      await page.locator('[data-left-tab="files"]').click()

      await page.locator('[data-toggle="ai"]').click()
      await tint('.yy-right-panel')
      await tint('.yy-ai-input-box')
      await page.getByLabel('AI 指令输入').fill('润色正文')
      await tint('.yy-ai-send')
      await page.getByRole('button', { name: '模型配置', exact: true }).click()
      await tint('.yy-ai-settings')
      await tint('.yy-ai-settings [role="combobox"]')
      await page.keyboard.press('Escape')
      await page.getByRole('button', { name: '默认提示词', exact: true }).click()
      await tint('.yy-ai-task-choice[aria-pressed="true"]')
      await tint('.yy-ai-template')
      await page.keyboard.press('Escape')

      await toggleMcp()
      await tint('.yy-mcp-bridge')
      await page.locator('[data-mcp-action="toggle-form"]').click()
      await tint('.yy-mcp-pane .yy-config-card input')
      await page.locator('[data-mcp-action="toggle-form"]').click()
      await toggleMcp()

      await page.locator('.yy-doc-title-btn').click()
      await tint('.yy-modal-quickopen')
      await page.keyboard.press('Escape')
      await page.getByRole('menuitem', { name: '编辑', exact: true }).click()
      await page.getByRole('menuitem', { name: /插件管理/ }).click()
      const plugins = page.getByRole('region', { name: '插件管理' })
      await plugins.getByRole('button', { name: '从文件安装…' }).waitFor()
      expect(await page.getByRole('dialog', { name: '插件管理' }).count()).toBe(0)
      await tint('.yy-plugin-manager')
      await page.keyboard.press('Escape')
      await plugins.waitFor({ state: 'hidden' })
      await page.getByRole('menuitem', { name: '编辑', exact: true }).click()
      await page.getByRole('menuitem', { name: /快捷键设置/ }).click()
      await tint('.yy-modal-shortcuts')
      await page.keyboard.press('Escape')

      await page.evaluate(`(async () => {
        const { readSetting } = await import('/src/dialogs.ts')
        void readSetting('资源设置', '输入地址。', 'https://example.test')
      })()`)
      await tint('.app-dialog')
      await tint('.app-dialog input')
      await tint('.app-dialog-primary')
      await page.keyboard.press('Escape')
    }
    const imported = await page.evaluate(() => {
      const { shell } = (window as unknown as Record<string, any>).__test
      shell.setThemes([{ id: 'imported', name: '导入的低对比度主题', styles: [`.document-theme {
        --side-bar-bg-color: #dfe6f2;
        --primary-color: #cdd5e6;
        color: #b2bcce;
      }`] }], 'imported')
      const styles = getComputedStyle(document.documentElement)
      const luminance = (name: string) => {
        const [red, green, blue] = styles.getPropertyValue(name).match(/\d+/g)!.map(value => {
          const channel = Number(value) / 255
          return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4
        })
        return .2126 * red + .7152 * green + .0722 * blue
      }
      return {
        sidebar: getComputedStyle(document.querySelector('.yy-left-panel')!).backgroundColor,
        accentContrast: (luminance('--yy-theme-surface') + .05) / (luminance('--yy-theme-accent') + .05),
      }
    })
    expect(imported.sidebar).toBe('rgb(223, 230, 242)')
    expect(imported.accentContrast).toBeGreaterThanOrEqual(4.5)
    await page.evaluate(() => (window as unknown as Record<string, any>).__test.shell.setThemes([], 'default'))
    expect(await page.locator('.yy-left-panel').evaluate(element => getComputedStyle(element).backgroundColor)).toBe('rgb(255, 255, 255)')
    expect(await page.locator('html').getAttribute('data-inkletter-theme')).toBeNull()
  }, 15_000)

  it('挂载外壳、文档容器状态、主题作用域隔离与切换', async () => {
    await mountTestHarness()

    const result = await page.evaluate(() => {
      const { shell, actions } = (window as unknown as Record<string, any>).__test
      shell.setState({
        title: '设计稿.md',
        path: '/ws/设计稿.md',
        dirty: true,
        mode: 'live',
        detail: '已同步',
        words: 128,
        characters: 512,
        line: 4,
        column: 9,
        workspace: '/ws',
        autosave: true,
        presentation: { focus: true, typewriter: true, spellcheck: true, readonly: true },
      })

      shell.setThemes([
        {
          id: 'warm-ink',
          name: '墨绿纸张',
          styles: [
            // Scoped theme styling for document container and #write
            '.document-theme { background-color: rgb(250, 245, 232); }',
            '#write { color: rgb(22, 91, 76); }',
            // Adversarial global button rule that must NOT break .yy-chrome buttons
            'button { background: rgb(255, 0, 0); color: rgb(255, 255, 0); }',
          ],
        },
        {
          id: 'night-pine',
          name: '夜松',
          styles: ['.document-theme { background-color: rgb(24, 32, 30); }'],
        },
      ], 'warm-ink')

      const paper = document.querySelector<HTMLElement>('.yy-paper.document-theme')!
      const write = document.querySelector<HTMLElement>('#write')!
      const modeBtn = document.querySelector<HTMLElement>('.yy-topbar .yy-btn, .yy-topbar .yy-tool-btn')!
      return {
        hasWriteInsideDocumentTheme: paper.contains(write),
        paperEditable: paper.dataset.editable,
        paperReadonly: paper.dataset.readonly,
        paperAriaReadonly: paper.getAttribute('aria-readonly'),
        paperBg: getComputedStyle(paper).backgroundColor,
        writeColor: getComputedStyle(write).color,
        chromeBtnBg: getComputedStyle(modeBtn).backgroundColor,
        title: document.querySelector('.yy-doc-title-text')?.textContent,
        dirtyVisible: !document.querySelector('.yy-dirty-dot')?.hasAttribute('hidden'),
        statusText: document.querySelector('.yy-status-detail')?.textContent,
        actionsCount: actions.length,
      }
    })

    expect(result.hasWriteInsideDocumentTheme).toBe(true)
    expect(result.paperEditable).toBe('false')
    expect(result.paperReadonly).toBe('true')
    expect(result.paperAriaReadonly).toBe('true')
    expect(result.paperBg).toBe('rgb(250, 245, 232)')
    expect(result.writeColor).toBe('rgb(22, 91, 76)')
    expect(result.chromeBtnBg).not.toBe('rgb(255, 0, 0)')
    expect(result.title).toBe('设计稿.md')
    expect(result.dirtyVisible).toBe(true)
    expect(result.statusText).toBe('已同步')

    const themes = await openViewSubmenu('文档主题')
    const night = themes.getByRole('menuitemradio', { name: '夜松' })
    await night.focus()
    await page.evaluate(() => {
      const { shell, builtinThemes } = (window as unknown as Record<string, any>).__test
      shell.setThemes([...builtinThemes, { id: 'night-pine', name: '夜松', styles: [] }], 'night-pine', [
        { id: 'typora-local', name: '本机新发现主题', styles: [] },
      ])
    })
    expect(await themes.getByRole('menuitemradio', { name: '本机新发现主题' }).isVisible()).toBe(true)
    expect(await night.getAttribute('aria-checked')).toBe('true')
    expect(await night.evaluate(element => element === document.activeElement)).toBe(true)
    expect(await themes.locator('.yy-theme-sample svg').count()).toBeGreaterThan(0)
    await page.keyboard.press('Enter')

    const imports = await openViewSubmenu('文档主题')
    await imports.getByRole('menuitem', { name: '导入本机 Typora 主题', exact: true }).click()
    const cssImport = await openViewSubmenu('文档主题')
    await cssImport.getByRole('menuitem', { name: '导入主题 CSS…', exact: true }).click()

    const dispatched = await page.evaluate(() => (window as unknown as Record<string, any>).__test.actions)
    expect(dispatched).toContainEqual({ type: 'theme', id: 'night-pine' })
    expect(dispatched).toContainEqual({ type: 'theme-import-typora' })
    expect(dispatched).toContainEqual({ type: 'theme-import' })
  })

  it('从桌面快捷键插入表格，Tab 续行且中文输入法组合不会触发行操作', async () => {
    await mountTestHarness()
    const mac = await page.evaluate(() => /mac/i.test(navigator.platform))
    const mod = mac ? 'Meta' : 'Control'
    const markdown = () => page.evaluate<string>('window.__test.editor.getMarkdown()')
    await page.evaluate(`(() => {
      const test = window.__test
      test.dispatch = action => { if (action.type === 'format') test.editor.format(action.format) }
      test.editor.setMarkdown('小节')
      test.editor.focus()
    })()`)
    await page.keyboard.press(`${mod}+4`)
    expect(await markdown()).toBe('#### 小节')
    await page.keyboard.press(`${mod}+0`)
    expect(await markdown()).toBe('小节')
    await page.evaluate('window.__test.editor.setMarkdown(""); window.__test.editor.focus()')
    await page.keyboard.press(mac ? 'Meta+Alt+T' : 'Control+T')
    const table = page.locator('#write table')
    const cellEditor = table.locator('.live-cell-editor .cm-content')
    await cellEditor.waitFor()
    await page.keyboard.insertText('名称')
    await page.keyboard.press('Tab')
    await page.keyboard.insertText('状态')
    await page.keyboard.press('Shift+Tab')
    expect(await cellEditor.innerText()).toBe('名称')
    await table.locator('td').last().click()
    const before = await markdown()
    await cellEditor.dispatchEvent('keydown', { key: 'Enter', isComposing: true, metaKey: mac, ctrlKey: !mac, bubbles: true })
    expect(await markdown()).toBe(before)
    await page.keyboard.press('Tab')
    await table.locator('tbody tr').nth(1).locator('td').first().locator('.live-cell-editor').waitFor()
    await page.keyboard.insertText('新行')
    expect(await markdown()).toContain('| 新行 |  |')
    await page.keyboard.press(`${mod}+Shift+Backspace`)
    await expect.poll(markdown).toBe(before)
    await page.evaluate('window.__test.editor.setMode("source"); window.__test.editor.undo()')
    expect(await markdown()).toContain('| 新行 |  |')
  })

  it('从表格右键菜单和键盘操作行列，保留对齐、隐藏数据、转义和混合换行', async () => {
    await mountTestHarness()
    const source = '# 前文\r\n\r\n| 名称 | 状态 |\r\n| :--- | ---: |\n| A\\|B | 先 | 原样保留 |\r\n| 后 | 完成 |\n\n后文'
    const markdown = () => page.evaluate<string>('window.__test.editor.getMarkdown()')
    await page.evaluate(value => (window as any).__test.editor.setMarkdown(value), source)
    const table = page.locator('#write table')
    const active = table.locator('.live-cell-editor .cm-content')
    const menu = page.getByRole('menu', { name: '文档编辑操作' })
    const submenu = page.getByRole('menu', { name: '表格', exact: true })
    const tableTrigger = menu.getByRole('menuitem', { name: '表格', exact: true })
    async function tableMenu(cell: Locator) {
      await cell.click({ button: 'right' })
      await tableTrigger.hover()
      await submenu.waitFor()
    }
    const command = (label: string) => submenu.getByRole('menuitem', { name: label })

    await table.getByRole('cell', { name: '先', exact: true }).click()
    const gap = await table.evaluate(element => {
      const rect = element.getBoundingClientRect()
      const block = element.closest('.live-table-preview')!.getBoundingClientRect()
      return { x: rect.left + 2, y: (rect.bottom + block.bottom) / 2 }
    })
    await page.mouse.click(gap.x, gap.y)
    const blank = source.indexOf('\n\n后文') + 1
    await expect.poll(() => page.evaluate('window.__test.editor.getSelection()')).toEqual({ anchor: blank, head: blank })
    await page.keyboard.insertText('继续写')
    expect(await markdown()).toBe(source.replace('\n\n后文', '\n继续写\n后文'))
    await page.evaluate('window.__test.editor.undo()')
    expect(await markdown()).toBe(source)

    await tableMenu(table.locator('th').first())
    expect(await menu.isVisible()).toBe(true)
    expect(await tableTrigger.getAttribute('aria-expanded')).toBe('true')
    const root = (await menu.boundingBox())!
    const panel = (await submenu.boundingBox())!
    expect(panel.x).toBeGreaterThanOrEqual(root.x + root.width - 2)
    await command('左侧插入列').hover()
    await expect.poll(() => submenu.isVisible()).toBe(true)
    expect(await command('删除行').isDisabled()).toBe(true)
    expect(await command('上方插入行').isDisabled()).toBe(true)
    expect(await command('下方插入行').locator('kbd').innerText()).toMatch(/⌘Enter|Ctrl\+Enter/)
    await command('左侧插入列').click()
    await active.waitFor()
    expect(await table.locator('th').count()).toBe(3)
    expect(await markdown()).toContain('| --- | :--- | ---: |\n|  | A\\|B | 先 | 原样保留 |')
    await tableMenu(active)
    await command('删除列').click()
    await expect.poll(markdown).toBe(source)

    await table.getByRole('cell', { name: '先', exact: true }).click()
    await page.keyboard.press('Alt+ArrowLeft')
    await active.waitFor()
    const reordered = source.replace('| 名称 | 状态 |', '| 状态 | 名称 |').replace('| :--- | ---: |', '| ---: | :--- |')
      .replace('| A\\|B | 先 |', '| 先 | A\\|B |').replace('| 后 | 完成 |', '| 完成 | 后 |')
    expect(await markdown()).toBe(reordered)
    await page.keyboard.press('Alt+ArrowDown')
    await active.waitFor()
    expect(await markdown()).toBe(reordered.replace('| 先 | A\\|B | 原样保留 |\r\n| 完成 | 后 |', '| 完成 | 后 |\r\n| 先 | A\\|B | 原样保留 |'))

    const mod = await page.evaluate(() => /mac/i.test(navigator.platform) ? 'Meta' : 'Control')
    await page.keyboard.press(`${mod}+Enter`)
    await table.locator('tbody tr').nth(2).locator('.live-cell-editor').waitFor()
    expect(await markdown()).toContain('| 先 | A\\|B | 原样保留 |\r\n|  |  |\n\n后文')

    await tableMenu(table.getByRole('columnheader', { name: '状态' }))
    await command('格式化表格源码').click()
    await active.waitFor()
    const formatted = await markdown()
    expect(formatted).toMatch(/\| -+: \| :-+ \|\n/)
    expect(formatted).toContain('A\\|B')
    expect(formatted).toContain('原样保留')
    await page.evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async text => { window.__test.copiedTable = text }
    } })`)
    await tableMenu(active)
    await command('复制表格').click()
    expect(await page.evaluate('window.__test.copiedTable')).toBe(formatted.slice('# 前文\r\n\r\n'.length, -'\n\n后文'.length))
    await tableMenu(table.getByRole('cell', { name: '完成', exact: true }))
    await command('删除表格').click()
    expect(await markdown()).toBe('# 前文\r\n\r\n\n\n后文')
    await page.evaluate('window.__test.editor.undo()')
    expect(await markdown()).toBe(formatted)
    await table.waitFor()

    // 整表入口只在悬停或键盘聚焦时显示，点击后的选区排除相邻段落。
    await page.mouse.move(10, 80)
    const handle = page.getByRole('button', { name: '选中整张表格并打开操作' })
    expect(await handle.evaluate(element => getComputedStyle(element).opacity)).toBe('0')
    await table.getByRole('columnheader', { name: '状态' }).hover()
    expect(await handle.evaluate(element => getComputedStyle(element).opacity)).toBe('1')
    await handle.click()
    expect(await menu.getByRole('menuitem', { name: '编辑单元格' }).isVisible()).toBe(true)
    expect(await tableTrigger.getAttribute('aria-expanded')).toBe('false')
    expect(await submenu.isVisible()).toBe(false)
    await tableTrigger.hover()
    expect(await tableTrigger.getAttribute('aria-expanded')).toBe('true')
    expect(await command('复制表格').isVisible()).toBe(true)
    expect(await command('格式化表格源码').isVisible()).toBe(true)
    expect(await command('删除表格').isVisible()).toBe(true)
    expect(await page.evaluate('window.__test.editor.getSelection()')).toEqual({
      anchor: '# 前文\r\n\r\n'.length, head: formatted.length - '\n\n后文'.length,
    })
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })

    const { width, height } = page.viewportSize()!
    await table.getByRole('cell', { name: '完成', exact: true }).evaluate((cell, { width, height }) =>
      cell.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: width - 10, clientY: height - 10 })), { width, height })
    await tableTrigger.hover()
    const rightRoot = (await menu.boundingBox())!
    const leftPanel = (await submenu.boundingBox())!
    expect(leftPanel.x + leftPanel.width).toBeLessThanOrEqual(rightRoot.x + 2)
    expect(leftPanel.y + leftPanel.height).toBeLessThanOrEqual(height)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await page.evaluate('window.__test.editor.setPresentation({ focus: false, typewriter: false, spellcheck: false, readonly: true })')
    await tableMenu(table.getByRole('cell', { name: '完成', exact: true }))
    expect(await command('删除表格').isDisabled()).toBe(true)
    expect(await command('复制表格').isEnabled()).toBe(true)
  })

  it('通过文件树和快速打开预览图片，实时图片与链接原文可以就地编辑', async () => {
    await mountTestHarness()
    const source = '![界面截图](diagram.png)\r\n\r\n[使用指南][guide]\n\n[guide]: https://example.test/guide\r\n\r\n普通段落'
    await page.evaluate(markdown => {
      const test = (window as any).__test
      const { shell, editor } = test
      shell.setState({ title: 'guide.md', path: '/ws/guide.md', workspace: '/ws', dirty: true, mode: 'live',
        detail: '', words: 1, characters: markdown.length, line: 1, column: 1, autosave: false,
        presentation: { focus: false, typewriter: false, spellcheck: false } })
      shell.setWorkspace([
        { path: '/ws/diagram.png', name: '界面截图.png', kind: 'image' },
        { path: '/ws/missing.png', name: '缺失图片.png', kind: 'image' },
      ])
      editor.setMarkdown(markdown)
      test.dispatch = (action: { type: string; format: string }) => {
        if (action.type === 'format') editor.format(action.format)
        if (action.type === 'undo') editor.undo()
      }
    }, source)
    const preview = page.getByRole('dialog', { name: '图片预览' })
    const image = page.locator('[data-path="/ws/diagram.png"] .yy-tree-main')
    await image.click()
    await preview.getByRole('img', { name: '界面截图.png' }).waitFor()
    expect(await preview.locator('img').evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0)
    expect(await preview.locator('header button').count()).toBe(0)
    await page.keyboard.press('Escape')
    await page.locator('[data-path="/ws/missing.png"] .yy-tree-main').click()
    await preview.getByText('无法预览此图片', { exact: false }).waitFor()
    await preview.getByRole('button', { name: '关闭图片预览' }).click()
    await page.locator('.yy-doc-title-btn').click()
    await page.locator('.yy-quickopen-input').fill('界面截图')
    await page.locator('.yy-quickopen-input').press('Shift+F10')
    await page.getByRole('menu', { name: '文件操作' }).getByRole('menuitem', { name: '预览图片' }).press('Enter')
    await preview.getByRole('img', { name: '界面截图.png' }).waitFor()
    await page.keyboard.press('Escape')
    expect(await page.evaluate('window.__test.imageReads')).toEqual([
      { root: '/ws', path: '/ws/diagram.png' }, { root: '/ws', path: '/ws/missing.png' }, { root: '/ws', path: '/ws/diagram.png' },
    ])
    expect(await page.evaluate('window.__test.editor.getMarkdown()')).toBe(source)

    const menu = page.getByRole('menu', { name: '文档编辑操作' })
    const picture = page.locator('#write .live-image-preview img')
    const imageSource = '#write .live-media-source'
    await picture.waitFor()
    expect(await page.locator(imageSource).count()).toBe(0)
    await picture.click()
    expect(await page.locator(imageSource).allTextContents()).toContain('![界面截图](diagram.png)')
    await page.evaluate('window.__test.editor.select({ anchor: 0, head: 0 })')
    await picture.click({ button: 'right' })
    await menu.getByRole('menuitem', { name: '选中图片原文' }).click()
    await page.keyboard.insertText('![更新截图](diagram.png)')
    const revised = source.replace('界面截图', '更新截图')
    expect(await page.evaluate('window.__test.editor.getMarkdown()')).toBe(revised)
    await page.getByRole('link', { name: '使用指南' }).click({ button: 'right' })
    await menu.getByRole('menuitem', { name: '打开链接' }).click()
    expect(await page.evaluate('window.__test.links')).toEqual(['https://example.test/guide'])
    await page.getByRole('link', { name: '使用指南' }).click({ button: 'right' })
    await menu.getByRole('menuitem', { name: '选中链接原文' }).click()
    expect(await page.locator(imageSource).allTextContents()).toEqual(['[使用指南][guide]'])
    expect(await page.evaluate('window.__test.editor.getSelection()')).toEqual({
      anchor: revised.indexOf('[使用指南]'), head: revised.indexOf('[使用指南]') + '[使用指南][guide]'.length,
    })

    const editable = page.getByRole('textbox', { name: 'Markdown 文档' })
    await page.evaluate(() => {
      const { editor } = (window as any).__test
      const start = editor.getMarkdown().indexOf('普通段落')
      editor.select({ anchor: start, head: start + '普通段落'.length })
    })
    await editable.press('Shift+F10')
    const inline = menu.getByRole('menuitem', { name: '行内样式' })
    const styles = page.getByRole('menu', { name: '行内样式', exact: true })
    await inline.press('ArrowRight')
    const bold = styles.getByRole('menuitem', { name: '加粗' })
    await expect.poll(() => bold.evaluate(element => document.activeElement === element)).toBe(true)
    await bold.press('ArrowLeft')
    expect(await styles.isVisible()).toBe(false)
    expect(await inline.evaluate(element => document.activeElement === element)).toBe(true)
    await inline.click()
    await bold.click()
    expect(await page.evaluate('window.__test.editor.getMarkdown()')).toBe(revised.replace('普通段落', '**普通段落**'))
    await editable.press('Shift+F10')
    await menu.getByRole('menuitem', { name: '撤销' }).click()
    expect(await page.evaluate('window.__test.editor.getMarkdown()')).toBe(revised)

    await page.evaluate('window.__test.editor.setPresentation({ focus: false, typewriter: false, spellcheck: false, readonly: true })')
    await editable.press('Shift+F10')
    expect(await menu.getByRole('menuitem', { name: '粘贴', exact: true }).count()).toBe(0)
    await menu.getByRole('menuitem', { name: '全选' }).click()
    expect(await page.evaluate('window.__test.editor.getSelection()')).toEqual({ anchor: 0, head: revised.length })
    await page.evaluate(() => {
      const { editor } = (window as any).__test
      editor.setPresentation({ focus: false, typewriter: false, spellcheck: false })
      editor.setMarkdown('## 活动安排\r\n\r\n```mermaid\r\nflowchart LR\r\n  A[布展] --> B[发布]\r\n```\r\n\r\n附记')
      editor.select({ anchor: 0, head: 0 })
    })
    const diagram = page.locator('.live-diagram-preview svg')
    await diagram.click({ button: 'right' })
    await menu.getByRole('menuitem', { name: '编辑图表' }).click()
    expect(await page.locator('#write .cm-line').getByText('```mermaid', { exact: true }).isVisible()).toBe(true)
    expect(await diagram.isVisible()).toBe(true)
  }, 20_000)

  it('文件树增删改、快速打开、大纲、跨文件检索与文内查找替换', async () => {
    await mountTestHarness()

    await page.evaluate(() => {
      const { shell } = (window as unknown as Record<string, any>).__test
      shell.setState({
        title: 'guide.md',
        path: '/ws/docs/guide.md',
        dirty: false,
        mode: 'live',
        detail: '',
        words: 10,
        characters: 30,
        line: 1,
        column: 1,
        workspace: '/ws',
        autosave: false,
        presentation: { focus: false, typewriter: false, spellcheck: false, readonly: false },
      })
      shell.setWorkspace([
        {
          path: '/ws/docs',
          name: '01.项目交付验收资料',
          children: [
            { path: '/ws/docs/guide.md', name: 'guide.md' },
            { path: '/ws/docs/notes.md', name: 'notes.md' },
          ],
        },
        { path: '/ws/README.md', name: 'README.md' },
        { path: '/ws/long.md', name: '这是一份需要完整显示名称的项目交付资料与现场验收记录.md' },
      ])
      shell.setOutline([
        { level: 1, title: '页屿测试文档', from: 0 },
        { level: 2, title: '二级标题', from: 18 },
      ])
      shell.setSearchResults([
        { path: '/ws/docs/notes.md', name: 'notes.md', line: 7, preview: '包含页屿关键字的段落' },
      ])
    })

    // 未悬停时目录名称占用整行，悬停后为操作按钮让位。
    const folder = page.locator('[data-path="/ws/docs"]')
    const folderLabel = folder.locator('.yy-tree-label')
    await page.mouse.move(600, 100)
    expect(await folder.locator('.yy-tree-actions').isVisible()).toBe(false)
    expect(await folderLabel.evaluate(label => label.scrollWidth <= label.clientWidth)).toBe(true)
    const fullWidth = (await folderLabel.boundingBox())!.width
    await folder.hover()
    expect(await folder.locator('.yy-tree-actions').isVisible()).toBe(true)
    expect((await folderLabel.boundingBox())!.width).toBeLessThan(fullWidth)
    await page.mouse.move(600, 100)
    expect((await folderLabel.boundingBox())!.width).toBe(fullWidth)
    const longRow = page.locator('[data-path="/ws/long.md"]')
    const longLabel = longRow.locator('.yy-tree-label')
    const idleHeight = (await longRow.boundingBox())!.height
    expect(await longLabel.evaluate(label => label.scrollWidth <= label.clientWidth)).toBe(true)
    await longRow.hover({ position: { x: 30, y: idleHeight - 5 } })
    expect(await longRow.locator('.yy-tree-actions').isVisible()).toBe(true)
    expect(await longLabel.evaluate(label => label.scrollWidth > label.clientWidth)).toBe(true)
    expect((await longRow.boundingBox())!.height).toBe(idleHeight)

    // Expand folder and open notes.md
    await page.click('[data-path="/ws/docs"] .yy-tree-main')
    await page.click('[data-path="/ws/docs/notes.md"] .yy-tree-main')

    // Create a file in workspace
    await page.click('[aria-label="新建文件"]')
    await page.fill('.yy-modal-prompt input', '草稿')
    await page.click('.yy-modal-prompt button[type="submit"]')

    const menu = page.getByRole('menu', { name: 'README.md 的操作' })
    const readme = page.locator('[data-path="/ws/README.md"] .yy-tree-main')
    await readme.click({ button: 'right' })
    await menu.getByRole('menuitem', { name: '重命名' }).click()
    await page.fill('.yy-modal-prompt input', 'INDEX.md')
    await page.click('.yy-modal-prompt button[type="submit"]')

    // 键盘打开右键菜单，移入废纸篓仍须确认。
    await readme.press('Shift+F10')
    await menu.getByRole('menuitem', { name: '移入废纸篓' }).click()
    await page.click('.yy-modal-prompt .yy-btn-danger')

    await folder.click({ button: 'right' })
    await page.getByRole('menu', { name: '01.项目交付验收资料 的操作' }).getByRole('menuitem', { name: '新建文件夹' }).click()
    await page.fill('.yy-modal-prompt input', '子目录')
    await page.click('.yy-modal-prompt button[type="submit"]')

    // Quick Open via title button + keyboard Enter
    await page.click('.yy-doc-title-btn')
    await page.fill('.yy-quickopen-input', 'guide')
    await page.keyboard.press('Enter')

    // Outline jump
    await page.click('[data-left-tab="outline"]')
    await page.click('.yy-outline-item[data-from="18"]')

    // Workspace search + jump
    await page.click('[data-left-tab="search"]')
    await page.click('[aria-label="切换正则检索"]')
    await page.fill('[aria-label="跨文件检索关键词"]', '页屿.*段落')
    await page.click('.yy-search-form button[type="submit"]')
    await page.click('.yy-search-item[data-line="7"]')

    // Find & Replace via keyboard + Escape restores focus to editor
    const modKey = platform() === 'darwin' ? 'Meta' : 'Control'
    await page.keyboard.press(`${modKey}+h`)
    expect(await page.locator('.yy-findbar .yy-toggle-chip svg').count()).toBe(3)
    await page.fill('.yy-find-input[aria-label="查找文本"]', '正文')
    await page.fill('.yy-find-input[aria-label="替换文本"]', '内容')
    await page.click('[aria-label="区分大小写"]')
    await page.keyboard.press('Enter')
    await page.click('.yy-replace-row button:has-text("全部替换")')
    await page.keyboard.press('Escape')

    const { actions, findHidden, focusInEditor } = await page.evaluate(() => {
      const testObj = (window as unknown as Record<string, any>).__test
      return {
        actions: testObj.actions,
        findHidden: document.querySelector('.yy-findbar')?.hasAttribute('hidden'),
        focusInEditor: Boolean(document.activeElement?.closest('#write, .yy-paper')),
      }
    })

    expect(findHidden).toBe(true)
    expect(focusInEditor).toBe(true)
    expect(actions).toContainEqual({ type: 'open-path', path: '/ws/docs/notes.md' })
    expect(actions).toContainEqual({ type: 'workspace-create', parent: '/ws/docs', name: '草稿.md', folder: false })
    expect(actions).toContainEqual({ type: 'workspace-create', parent: '/ws/docs', name: '子目录', folder: true })
    expect(actions).toContainEqual({ type: 'workspace-rename', path: '/ws/README.md', name: 'INDEX.md' })
    expect(actions).toContainEqual({ type: 'workspace-trash', path: '/ws/README.md' })
    expect(actions).toContainEqual({ type: 'open-path', path: '/ws/docs/guide.md' })
    expect(actions).toContainEqual({ type: 'outline', from: 18 })
    expect(actions).toContainEqual({ type: 'search-workspace', text: '页屿.*段落', regex: true })
    expect(actions).toContainEqual({ type: 'open-path', path: '/ws/docs/notes.md', line: 7 })
    expect(actions).toContainEqual({
      type: 'find',
      query: { text: '正文', replacement: '内容', regex: false, matchCase: true, wholeWord: false },
      operation: 'next',
    })
    expect(actions).toContainEqual({
      type: 'find',
      query: { text: '正文', replacement: '内容', regex: false, matchCase: true, wholeWord: false },
      operation: 'replace-all',
    })

    // Menus: File -> Export PDF, Format -> Table, View -> Autosave / Presentation
    await page.click('[data-menu="file"]')
    await page.click('.yy-submenu-trigger:has-text("导出为")')
    await page.click('.yy-submenu-panel .yy-menu-item:has-text("PDF 文档")')

    await page.click('[data-menu="format"]')
    await page.click('.yy-menu-popover .yy-menu-item:has-text("表格")')

    await page.click('[data-status-toggle="autosave"]')
    await page.click('[data-status-toggle="typewriter"]')

    const menuActions = await page.evaluate(() => (window as unknown as Record<string, any>).__test.actions)
    expect(menuActions).toContainEqual({ type: 'export', format: 'pdf' })
    expect(menuActions).toContainEqual({ type: 'format', format: 'table' })
    expect(menuActions).toContainEqual({ type: 'autosave', enabled: true })
    expect(menuActions).toContainEqual({
      type: 'presentation',
      value: { focus: false, typewriter: true, spellcheck: false, readonly: false },
    })
  })

  it('从桌面右键菜单复制 HTML、剪切和原样粘贴后保留 Markdown 换行', async () => {
    const markdown = '**第一行**\r\n第二行'
    await page.goto(`${baseUrl}/__ui_harness__`)
    await page.evaluate(`(async () => {
      const { mockIPC, mockWindows } = await import('/node_modules/@tauri-apps/api/mocks.js')
      const path = '/ws/剪贴板.md'
      const text = ${JSON.stringify(markdown)}
      let first = true
      let copied = ''
      mockWindows('main')
      mockIPC((cmd, args) => {
        switch (cmd) {
          case 'settings_load': return { animations: false, autosave: false }
          case 'theme_list': case 'plugin_list': case 'typora_theme_paths': case 'settings_recent': return []
          case 'ai_settings': return { providers: [], active: null }
          case 'open_document': return { path, name: '剪贴板.md', text, version: '1', bom: false }
          case 'document_version': return '1'
          case 'document_window_request': if (first) { first = false; return { path } } return null
          default: return null
        }
      }, { shouldMockEvents: true })
      Object.defineProperty(navigator, 'clipboard', { value: {
        async writeText(value) { copied = value; window.__copiedMarkdown = value },
        async readText() { return copied },
        async write(items) { window.__copiedHtml = await (await items[0].getType('text/html')).text() },
      } })
      await import('/src/main.ts')
    })()`)
    await page.getByText('剪贴板.md', { exact: true }).waitFor()
    const editor = page.getByRole('textbox', { name: 'Markdown 文档' })
    const menu = page.getByRole('menu', { name: '文档编辑操作' })
    async function command(name: string) {
      await editor.press('Shift+F10')
      await menu.getByRole('menuitem', { name, exact: true }).click()
    }
    await command('全选')
    await command('复制为 HTML')
    await expect.poll(() => page.evaluate('window.__copiedHtml')).toContain('<strong>第一行</strong>')
    await command('剪切')
    expect(await page.evaluate('window.__copiedMarkdown')).toBe(markdown)
    await expect.poll(() => editor.innerText()).not.toContain('第一行')
    await command('粘贴为纯文本')
    await expect.poll(() => editor.innerText()).toContain('第二行')
    await command('全选')
    await command('复制')
    await expect.poll(() => page.evaluate('window.__copiedMarkdown')).toBe(markdown)
  }, 15_000)

  it('左右侧栏平滑展开收起，动画期间正文列宽固定，支持关闭动效', async () => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await mountTestHarness()
    const toggle = (side: 'left' | 'right') => page.evaluate(async side => {
      const slot = document.querySelector<HTMLElement>('.yy-sidebar-slot-' + side)!
      const panel = slot.querySelector('aside')!
      const paper = document.querySelector('.yy-paper')!
      const button = document.querySelector<HTMLButtonElement>(`[data-toggle="${side === 'left' ? 'left' : 'ai'}"]`)!
      const width = () => slot.getBoundingClientRect().width
      const start = width()
      if (start) slot.querySelector<HTMLElement>('button')?.focus()
      button.click()
      const inert = slot.inert
      const focusReturned = document.activeElement?.matches('.cm-content')
      const animation = panel.getAnimations().find(item => (item as CSSTransition).transitionProperty === 'transform')
      const column = paper.getBoundingClientRect().width
      let translation = 0
      let middleColumn = column
      if (animation) {
        animation.pause()
        animation.currentTime = 80
        translation = Math.abs(new DOMMatrixReadOnly(getComputedStyle(panel).transform).m41)
        middleColumn = paper.getBoundingClientRect().width
        animation.finish()
      }
      return { start, translation, columns: [column, middleColumn, paper.getBoundingClientRect().width], end: width(), animated: !!animation, inert, focusReturned }
    }, side)

    for (const [side, size] of [['left', 220], ['right', 360]] as const) {
      if (side === 'right') await toggle(side)
      const close = await toggle(side)
      expect(close).toMatchObject({ start: size, end: 0, animated: true, inert: true, focusReturned: true })
      expect(close.translation).toBeGreaterThan(0)
      expect(close.translation).toBeLessThan(size)
      expect(new Set(close.columns).size).toBe(1)
      const open = await toggle(side)
      expect(open).toMatchObject({ start: 0, end: size, animated: true, inert: false })
      expect(open.translation).toBeGreaterThan(0)
      expect(open.translation).toBeLessThan(size)
      expect(new Set(open.columns).size).toBe(1)
    }

    const viewMenu = page.locator('[data-menu="view"]')
    const transition = () => viewMenu.evaluate(control => getComputedStyle(control).transitionProperty)
    expect(await transition()).toContain('background-color')
    await viewMenu.hover()
    await page.mouse.down()
    try {
      await expect.poll(() => viewMenu.evaluate(control => getComputedStyle(control).scale)).toBe('0.97')
    } finally {
      await page.mouse.up()
    }
    await page.keyboard.press('Escape')
    const motion = page.getByRole('menuitemcheckbox', { name: '界面动画' })
    await viewMenu.click()
    expect(await motion.getAttribute('aria-checked')).toBe('true')
    await motion.click()
    expect(await page.evaluate(() => (window as unknown as Record<string, any>).__test.actions)).toContainEqual({ type: 'animations', enabled: false })
    const preference = (animations: boolean) => page.evaluate(animations => {
      const { shell } = (window as unknown as Record<string, any>).__test
      shell.setState({ title: '未命名.md', path: null, mode: 'live', workspace: null, animations,
        presentation: { focus: false, typewriter: false, spellcheck: false } })
    }, animations)
    await preference(false)
    expect(await transition()).toBe('none')
    expect(await toggle('left')).toMatchObject({ start: 220, end: 0, animated: false })
    await viewMenu.click()
    expect(await motion.getAttribute('aria-checked')).toBe('false')
    expect(await page.locator('.yy-menu-popover').evaluate(item => getComputedStyle(item).animationDuration)).toBe('0s')
    await page.keyboard.press('Escape')

    await page.emulateMedia({ reducedMotion: 'reduce' })
    await preference(true)
    expect(await transition()).toBe('none')
    expect(await toggle('left')).toMatchObject({ start: 0, end: 220, animated: false })
    await page.locator('.yy-doc-title-btn').click()
    expect(await page.locator('.yy-modal-backdrop').evaluate(item => getComputedStyle(item).animationDuration)).toBe('0s')
    await page.keyboard.press('Escape')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
  })

  it('从供应商读取模型，筛选后添加到配置，网络失败时可继续手动填写', async () => {
    await mountTestHarness(false, true)
    await page.locator('[data-toggle="ai"]').click()
    await page.getByRole('button', { name: '模型配置', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '模型配置' })
    await settings.getByLabel('供应商名称').fill('测试供应商')
    const endpoint = settings.getByLabel('API 地址')
    await endpoint.fill('http://models.example.test:8080/team/v1')
    await settings.locator('input[type="password"]').fill('fixture-key')
    await settings.getByRole('button', { name: '获取模型' }).click()
    const options = settings.getByRole('group', { name: '可用模型' })
    await options.getByRole('checkbox', { name: /alpha-write/ }).check()
    const filter = settings.getByRole('searchbox', { name: '筛选可用模型' })
    await filter.fill('beta')
    await options.getByRole('checkbox', { name: 'beta-code' }).check()
    await settings.getByRole('button', { name: '添加所选' }).click()
    expect(await settings.getByRole('textbox', { name: /模型 ID/ }).count()).toBe(2)
    expect(await settings.getByLabel('模型 ID 1').inputValue()).toBe('alpha-write')
    expect(await settings.getByLabel('模型 ID 2').inputValue()).toBe('beta-code')
    expect(await settings.getByLabel('模型显示名 1').getAttribute('placeholder')).toBe('Alpha 写作')
    expect(await settings.getByLabel('模型输入上限 1').getAttribute('placeholder')).toBe('59904')
    expect(await settings.getByLabel('模型输出上限 1').getAttribute('placeholder')).toBe('4096')
    await settings.getByLabel('模型显示名 1').fill('编辑专用')
    await settings.getByLabel('模型输入上限 1').fill('24000')
    await settings.getByLabel('模型输出上限 1').fill('2048')
    await settings.getByLabel('模型思考强度 1').selectOption('high')

    await endpoint.fill('https://offline.example.test/v1')
    await settings.getByRole('button', { name: '获取模型' }).click()
    await settings.getByText('无法连接供应商').waitFor()
    expect(await settings.getByLabel('模型 ID 2').inputValue()).toBe('beta-code')
    await endpoint.fill('http://models.example.test:8080/team/v1')
    await settings.getByRole('button', { name: '获取模型' }).click()
    await settings.getByText('已获取 1 个现有模型的规格，可以保存配置').waitFor()
    expect(await settings.getByLabel('模型显示名 1').inputValue()).toBe('编辑专用')
    expect(await settings.getByLabel('模型输出上限 1').inputValue()).toBe('2048')
    await settings.getByRole('button', { name: '保存配置' }).click()
    expect(await page.evaluate('window.__test.modelRequests[0]')).toMatchObject({
      endpoint: 'http://models.example.test:8080/team/v1', protocol: 'chat', key: 'fixture-key',
    })
    expect(await page.evaluate('window.__test.actions.at(-1).provider.models')).toEqual(['alpha-write', 'beta-code'])
    expect(await page.evaluate('window.__test.actions.at(-1).provider.modelOptions["alpha-write"]')).toEqual({
      displayName: '编辑专用', inputTokens: 24000, outputTokens: 2048, reasoningEffort: 'high',
      detected: { displayName: 'Alpha 写作', contextTokens: 64000, outputTokens: 4096, reasoningEfforts: ['low', 'high'] },
    })
  }, 10000)

  it('拖动两侧分隔线和键盘微调后记住宽度，窄窗口中保留正文', async () => {
    await mountTestHarness()
    await page.locator('[data-toggle="ai"]').click()
    const left = page.getByRole('separator', { name: '调整左侧栏宽度' })
    const right = page.getByRole('separator', { name: '调整右侧栏宽度' })
    async function drag(grip: Locator, dx: number) {
      const bounds = (await grip.boundingBox())!
      const x = bounds.x + bounds.width / 2
      const y = bounds.y + bounds.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + dx, y, { steps: 4 })
      await page.mouse.up()
    }
    await drag(left, 84)
    await drag(right, -120)
    await right.press('ArrowLeft')
    expect(await left.getAttribute('aria-valuenow')).toBe('304')
    expect(await right.getAttribute('aria-valuenow')).toBe('496')
    expect(await page.evaluate('window.__test.actions.filter(item => item.type === "sidebar-resize")')).toEqual([
      { type: 'sidebar-resize', side: 'left', width: 304 },
      { type: 'sidebar-resize', side: 'right', width: 480 },
      { type: 'sidebar-resize', side: 'right', width: 496 },
    ])
    await page.locator('[data-right-tab="mcp"]').click()
    expect(await right.getAttribute('aria-valuenow')).toBe('496')
    await page.getByRole('button', { name: '关闭右侧协作栏' }).click()
    expect(await right.count()).toBe(0)
    await page.locator('[data-toggle="ai"]').click()
    expect(await right.getAttribute('aria-valuenow')).toBe('496')
    try {
      await page.setViewportSize({ width: 640, height: 860 })
      await expect.poll(() => page.locator('.yy-paper').evaluate(node => node.clientWidth)).toBeGreaterThanOrEqual(192)
      expect(Number(await right.getAttribute('aria-valuenow'))).toBeGreaterThanOrEqual(248)
      expect(Number(await left.getAttribute('aria-valuenow'))).toBeGreaterThanOrEqual(192)
    } finally {
      await page.setViewportSize({ width: 1360, height: 860 })
    }
    await expect.poll(() => right.getAttribute('aria-valuenow')).toBe('496')
    expect(await left.getAttribute('aria-valuenow')).toBe('304')
  })

  it('在桌面侧栏渲染历史和流式 Markdown，宽表和代码可横向滚动', async () => {
    await mountTestHarness()
    const fence = '\x60'.repeat(3)
    const column = Array.from({ length: 12 }, (_, i) => '第' + (i + 1) + '列')
    const answer = [
      '## 回复排版', '', '', '', '- **粗体项目**', '', '- 第二项', '',
      '| ' + column.join(' | ') + ' |', '| ' + column.map(() => '---:').join(' | ') + ' |',
      '| ' + column.map(() => '详情').join(' | ') + ' |', '', fence + 'js',
      'const code = "' + 'value'.repeat(160) + '"', '', 'console.log(code)', fence, '',
      '[参考链接](https://example.test/docs)', '', '![图片说明](https://example.test/picture.png)',
    ].join('\n')
    await page.evaluate(answer => {
      const native = window as unknown as Record<string, any>
      native.__TAURI_INTERNALS__ = { invoke: async (command: string, args: unknown) => { native.__clickedLink = { command, args } } }
      native.__test.shell.setAI({
        settings: { providers: [], active: null }, prompts: {}, context: null,
        messages: [{ role: 'user', text: '**让我看原样输入**' }, { role: 'assistant', text: answer }],
        stream: '### 流式标题\n\n\n\n- 实时 **加粗**\n\n- 第二条', pending: true, error: '', suggestion: null, canRetry: false,
      })
    }, answer)
    await page.locator('[data-toggle="ai"]').click()
    const assistant = page.locator('.yy-ai-messages .yy-msg-assistant')
    await assistant.getByRole('heading', { name: '回复排版' }).waitFor()
    expect(await assistant.locator('li strong').textContent()).toBe('粗体项目')
    const listGap = (list: Locator) => list.evaluate(node => {
      const [first, second] = node.querySelectorAll('li > p')
      return second.getBoundingClientRect().top - first.getBoundingClientRect().bottom
    })
    expect(await listGap(assistant.locator('ul'))).toBeLessThan(20)
    expect(await assistant.locator('th').first().evaluate(node => getComputedStyle(node).textAlign)).toBe('right')
    expect(await assistant.locator('.yy-markdown-table-scroll').evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
    expect(await assistant.locator('pre').evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
    expect(await assistant.locator('pre').textContent()).toContain('\n\nconsole.log(code)')
    expect(await assistant.locator('img').count()).toBe(0)
    expect(await page.locator('.yy-msg-user .yy-msg-body').textContent()).toBe('**让我看原样输入**')
    await page.getByRole('heading', { name: '流式标题' }).waitFor()
    expect(await page.locator('.yy-ai-conversation > .yy-msg-assistant li strong').textContent()).toBe('加粗')
    expect(await listGap(page.locator('.yy-ai-conversation > .yy-msg-assistant ul'))).toBeLessThan(20)
    await assistant.getByRole('link', { name: '参考链接' }).click()
    expect(await page.evaluate('window.__clickedLink')).toEqual({ command: 'visit_link', args: { url: 'https://example.test/docs' } })
  }, 10000)

  it('桌面对话可保存和切换，压缩后用摘要续接且重复提交只发送一次', async () => {
    await mountTestHarness()
    await page.evaluate(String.raw`(async () => {
      const { Writing } = await import('/src/ai.ts')
      const { shell, editor } = window.__test
      const scope = 'fixture\nhttps://models.example.test/v1'
      const oldId = '81d31869-b85f-4c20-b984-3d1f5b067c88'
      const archive = { conversations: [{ id: oldId, scope, title: '原项目',
        messages: [
          { role: 'user', text: '只保留在原始记录的标记' }, { role: 'assistant', text: '已确认需求' },
          { role: 'user', text: '采购完成了吗' }, { role: 'assistant', text: '尚待复核' },
          { role: 'user', text: '需要复核哪个项目' }, { role: 'assistant', text: '设备清单' }
        ], summary: '', covered: 0, updated: 1
      }], selected: { [scope]: oldId } }
      const callbacks = new Map()
      let id = 0
      const observed = []
      const modelOptions = { 'writer-alt': { displayName: '快速写作', reasoningEffort: 'medium' } }
      const catalog = { providers: [{ id: 'fixture', endpoint: 'https://models.example.test/v1',
        protocol: 'chat', name: '测试模型', models: ['deepseek-v4.1-flash', 'writer-alt'], modelOptions, hasKey: false }],
        active: { providerId: 'fixture', model: 'deepseek-v4.1-flash' } }
      window.__desktopAi = { observed, archive }
      window.__TAURI_INTERNALS__ = {
        transformCallback(fn) { callbacks.set(++id, fn); return id },
        unregisterCallback(i) { callbacks.delete(i) },
        async invoke(cmd, data) {
          if (cmd === 'ai_model_select') {
            const { model, reasoningEffort } = data.selection
            if (data.updateEffort) (modelOptions[model] ??= {}).reasoningEffort = reasoningEffort
            catalog.active = { ...data.selection, reasoningEffort: modelOptions[model]?.reasoningEffort }
          }
          if (cmd === 'ai_settings' || cmd === 'ai_model_select') return structuredClone(catalog)
          if (cmd === 'ai_conversations') {
            if (data?.value) Object.assign(archive, structuredClone(data.value))
            return data?.value ? null : structuredClone(archive)
          }
          if (cmd === 'ai_agent_turn') {
            const request = structuredClone(data.request)
            observed.push({ command: cmd, id: request.id, sessionId: request.sessionId, request })
            const send = callbacks.get(data.event.id)
            const plan = { id: 'plan', name: 'update_plan', arguments: JSON.stringify({ plan: [{ step: '整理摘要任务', status: 'completed' }] }) }
            const text = request.history.length ? '## 智能体结论\n\n已复核。' : ''
            send({ index: 0, message: { kind: 'reasoning', text: text ? '复核工具结果。' : '先读取材料。' } })
            if (text) send({ index: 1, message: { kind: 'delta', text } })
            send({ index: text ? 2 : 1, end: true })
            return { text, calls: text ? [] : [plan], output: [{ role: 'assistant', content: text }] }
          }
          if (cmd !== 'ai_stream') return null
          const messages = structuredClone(data.messages)
          observed.push({ command: cmd, id: data.id, sessionId: data.sessionId, selection: data.selection, messages })
          const send = callbacks.get(data.event.id)
          if (window.__desktopAi.failNext) {
            window.__desktopAi.failNext = false
            send({ index: 0, end: true })
            throw new Error('测试供应商拒绝请求')
          }
          send({ index: 0, message: { kind: 'reasoning', text: '先核对**写作要求**。' } })
          if (messages.at(-1).text.endsWith('检查连续提交')) await new Promise(resolve => { window.__finishOnce = resolve })
          const text = messages[0].text.startsWith('压缩这段') ? window.__desktopAi.summary ?? '已压缩的历史重点' : window.__desktopAi.reply ?? '收到。'
          send({ index: 1, message: { kind: 'delta', text } })
          send({ index: 2, message: { kind: 'done' } })
          send({ index: 3, end: true })
          return null
        }
      }
      const writing = new Writing(view => shell.setAI(view))
      let revision = 1
      window.__desktopAi.changeDocument = () => { editor.setMarkdown('# 选区已经改动'); revision++ }
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async text => { window.__desktopAi.copied = text },
      } })
      window.__desktopAi.reload = async () => { const reopened = new Writing(view => shell.setAI(view)); await reopened.load(); window.__test.writing = reopened }
      window.__test.writing = writing
      window.__test.dispatch = async (action) => {
        const current = window.__test.writing
        if (action.type === 'ai-send') await current.send(action.intent, action.prompt, editor, 1, revision, { agent: action.agent })
        else if (action.type === 'ai-context') current.preview(action.scope, editor, 1, revision, '测试.md')
        else if (action.type === 'ai-model-select') await current.configure(action)
        else if (action.type === 'ai-retry') await current.retry()
        else if (action.type === 'ai-compress' || action.type.startsWith('ai-chat-')) await current.manageChat(action)
      }
      await writing.load()
    })()`)
    await page.locator('[data-toggle="ai"]').click()
    const chats = page.getByRole('button', { name: '对话管理' })
    const manage = page.getByRole('dialog', { name: '对话管理' })
    const composer = page.getByLabel('AI 指令输入')
    const send = page.getByRole('button', { name: '发送', exact: true })
    const effort = page.getByRole('combobox', { name: '思考强度' })
    const chooseEffort = async (level: '低' | '最高') => {
      const label = '思考 · ' + level
      await effort.click()
      await page.getByRole('option', { name: label, exact: true }).click()
      await expect.poll(() => effort.textContent()).toBe(label)
    }
    await chooseEffort('低')
    const models = page.getByRole('combobox', { name: '切换模型' })
    await composer.fill('/model')
    await composer.press('Enter')
    await page.getByRole('option', { name: /快速写作.*writer-alt/ }).click()
    await expect.poll(() => models.textContent()).toBe('测试模型 · 快速写作')
    expect(await effort.textContent()).toBe('思考 · 中')
    await models.click()
    await page.getByRole('option', { name: /deepseek-v4\.1-flash/ }).click()
    await expect.poll(() => effort.textContent()).toBe('思考 · 低')
    await chats.click()
    await manage.getByRole('button', { name: '原项目', exact: true }).click({ button: 'right' })
    await manage.getByRole('menu', { name: '对话操作' }).getByRole('menuitem', { name: '重命名' }).click()
    await manage.getByLabel('对话标题').fill('设备复核')
    await manage.getByRole('button', { name: '保存标题' }).click()
    await manage.getByRole('button', { name: '设备复核', exact: true }).waitFor()
    await manage.getByRole('button', { name: '关闭' }).click()
    await composer.fill('/')
    await composer.press('ArrowDown')
    expect(await page.getByRole('option', { name: /\/new.*新建对话/ }).getAttribute('aria-selected')).toBe('true')
    await composer.press('Enter')
    await expect.poll(() => chats.getAttribute('title')).toBe('新对话')
    await composer.fill('检查连续提交')
    await composer.evaluate(input => {
      const form = input.closest('form')!
      form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }))
      form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }))
    })
    await expect.poll(() => page.evaluate('window.__desktopAi.observed.length')).toBe(1)
    expect(await page.evaluate('window.__desktopAi.observed[0].selection.reasoningEffort')).toBe('low')
    await page.locator('.yy-ai-conversation > .yy-msg-assistant details[open]').getByText('写作要求', { exact: true }).waitFor()
    expect(await effort.getAttribute('aria-disabled')).toBe('true')
    expect(await page.locator('.yy-msg-user').count()).toBe(1)
    await page.evaluate('window.__finishOnce()')
    await page.getByText('收到。', { exact: true }).waitFor()
    const finishedThought = page.locator('.yy-ai-messages .yy-ai-reasoning')
    expect(await finishedThought.getAttribute('open')).toBeNull()
    await finishedThought.locator('summary').click()
    await finishedThought.getByText('写作要求', { exact: true }).waitFor()
    await chooseEffort('最高')
    await page.evaluate('window.__desktopAi.failNext = true')
    await page.getByRole('button', { name: '重新生成上条回复' }).click()
    await page.getByText('测试供应商拒绝请求', { exact: true }).waitFor()
    expect(await page.locator('.yy-ai-messages .yy-msg-assistant').count()).toBe(1)
    expect(await page.getByText('收到。', { exact: true }).isVisible()).toBe(true)
    await page.evaluate(`window.__desktopAi.reply = '**新的回复**'`)
    await page.getByRole('button', { name: '重试上次请求' }).click()
    await expect.poll(() => page.evaluate('window.__desktopAi.observed.length')).toBe(3)
    expect(await page.evaluate('window.__desktopAi.observed[2].selection.reasoningEffort')).toBe('max')
    await page.evaluate('window.__finishOnce()')
    await page.getByText('新的回复', { exact: true }).waitFor()
    const retries = await page.evaluate('window.__desktopAi.observed.slice(0, 3)') as { id: string; sessionId: string }[]
    expect(new Set(retries.map(item => item.id)).size).toBe(3)
    expect(retries[0].sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(retries.map(item => item.sessionId)).toEqual(Array(3).fill(retries[0].sessionId))
    expect(retries[0].sessionId).not.toBe('81d31869-b85f-4c20-b984-3d1f5b067c88')
    expect(await page.locator('.yy-ai-messages .yy-msg-assistant').count()).toBe(1)
    expect(await page.locator('.yy-msg-user').count()).toBe(1)
    await page.getByRole('button', { name: '复制 Markdown' }).click()
    await expect.poll(() => page.evaluate('window.__desktopAi.copied')).toBe('**新的回复**')

    await page.getByRole('combobox', { name: '添加上下文' }).click()
    await page.getByRole('option', { name: '全文' }).click()
    await page.getByRole('combobox', { name: '写作操作' }).click()
    await page.getByRole('option', { name: '扩写' }).click()
    await page.evaluate('window.__desktopAi.changeDocument()')
    await composer.fill('写作范围已经修改')
    await send.click()
    await page.getByText('已选上下文发生变化，请重新添加后发送').waitFor()
    expect(await composer.inputValue()).toBe('写作范围已经修改')
    expect(await page.evaluate('window.__desktopAi.observed.length')).toBe(3)
    await page.getByRole('combobox', { name: '写作操作' }).click()
    await page.getByRole('option', { name: '对话', exact: true }).click()
    await chats.click()
    await manage.getByRole('button', { name: '设备复核', exact: true }).click()
    await page.evaluate('window.__desktopAi.summary = "更长的摘要".repeat(40)')
    await composer.fill('/compact')
    await composer.press('Enter')
    await page.getByText('本次摘要未缩短上下文', { exact: false }).waitFor()
    expect(await page.evaluate('window.__desktopAi.archive.conversations.find(item => item.title === "设备复核").covered')).toBe(0)
    await page.evaluate('delete window.__desktopAi.summary')
    await composer.fill('/comp')
    await page.getByRole('listbox', { name: 'AI 命令' }).getByRole('option', { name: /\/compact.*压缩上下文/ }).waitFor()
    await composer.press('Enter')
    const summary = page.locator('.yy-ai-conversation > .yy-ai-compaction')
    await summary.getByText(/上下文摘要 · 4 条 · .* → 8 字符/).click()
    await summary.getByText('已压缩的历史重点', { exact: true }).waitFor()
    expect(await page.locator('.yy-msg-user').getByText('/compact', { exact: true }).count()).toBe(0)
    await chats.click()
    await manage.getByText('已压缩 4 条消息').waitFor()
    await manage.locator('.yy-ai-compaction summary').click()
    await manage.getByText('已压缩的历史重点', { exact: true }).waitFor()
    await manage.getByRole('button', { name: '关闭' }).click()
    expect(await page.getByText('只保留在原始记录的标记', { exact: true }).count()).toBe(1)
    await page.getByRole('button', { name: '智能体', exact: true }).click()
    await composer.fill('继续旧项目')
    await send.click()
    await page.getByRole('heading', { name: '智能体结论' }).waitFor()
    await page.getByRole('list', { name: '执行计划' }).getByText('整理摘要任务').waitFor()
    const request = JSON.stringify(await page.evaluate('window.__desktopAi.observed.at(-1).request'))
    expect(request).toContain('已压缩的历史重点')
    expect(request).not.toContain('只保留在原始记录的标记')
    expect(await page.evaluate('window.__desktopAi.archive.conversations.length')).toBe(2)
    await page.evaluate('window.__desktopAi.reload()')
    await page.getByRole('heading', { name: '智能体结论' }).waitFor()
    expect(await effort.textContent()).toBe('思考 · 最高')
    const exchange = page.locator('.yy-ai-messages .yy-ai-exchange').last()
    const agentThoughts = exchange.locator('.yy-ai-reasoning')
    expect(await agentThoughts.count()).toBe(2)
    await agentThoughts.first().locator('summary').click()
    await agentThoughts.last().locator('summary').click()
    expect(await agentThoughts.locator('p').allTextContents()).toEqual(['先读取材料。', '复核工具结果。'])
    expect(await exchange.locator('.yy-ai-trace > *').evaluateAll(nodes => nodes.map(node => node.matches('details') ? '思考' : node.querySelector('strong')?.textContent)))
      .toEqual(['思考', '更新执行计划'])
    await chats.click()
    await manage.getByRole('button', { name: '删除 检查连续提交' }).click()
    await manage.getByRole('button', { name: '确认删除' }).click()
    await expect.poll(() => page.evaluate('window.__desktopAi.archive.conversations.length')).toBe(1)

    await manage.getByRole('button', { name: '关闭' }).click()
    await page.evaluate(() => {
      const fixture = (window as unknown as Record<string, any>).__desktopAi
      const chat = fixture.archive.conversations[0]
      chat.summary = ''
      chat.covered = 0
      chat.messages = [
        { role: 'user', text: '需要自动压缩的旧段'.repeat(3000) }, { role: 'assistant', text: '确认旧段' },
        ...Array.from({ length: 3 }, (_, i) => [{ role: 'user', text: '保留的问题 ' + i }, { role: 'assistant', text: '保留的回答 ' + i }]).flat(),
      ]
    })
    await page.evaluate('window.__desktopAi.reload()')
    await composer.fill('验证自动压缩')
    await send.click()
    await page.getByRole('heading', { name: '智能体结论' }).waitFor()
    expect(await page.evaluate('window.__desktopAi.observed.slice(-3).map(item => item.command)'))
      .toEqual(['ai_stream', 'ai_agent_turn', 'ai_agent_turn'])
    expect(await page.evaluate('window.__desktopAi.observed.slice(-3).map(item => item.sessionId)'))
      .toEqual(Array(3).fill('81d31869-b85f-4c20-b984-3d1f5b067c88'))
    const shortened = JSON.stringify(await page.evaluate('window.__desktopAi.observed.at(-1).request'))
    expect(shortened).toContain('已压缩的历史重点')
    expect(shortened).toContain('保留的问题 2')
    expect(shortened).not.toContain('需要自动压缩的旧段')
  }, 20000)

  it('智能体逐轮等待批准，越界工具被审核拒绝，拒绝和取消会停止', async () => {
    await mountTestHarness()
    await page.evaluate(String.raw`(async () => {
      const { mockIPC } = await import('/node_modules/@tauri-apps/api/mocks.js')
      const { Writing } = await import('/src/ai.ts')
      const { shell, editor } = window.__test
      const observed = window.__agentApprovals = []
      mockIPC(async (command, data) => {
        if (command === 'ai_settings') return {
          providers: [{ id: 'fixture', name: '测试服务', endpoint: 'https://agent.example.test/v1', protocol: 'chat', models: ['write'], hasKey: false }],
          active: { providerId: 'fixture', model: 'write' },
        }
        if (command !== 'ai_agent_turn') return null
        const { request, event } = data
        observed.push(structuredClone(request))
        window.__TAURI_INTERNALS__.runCallback(event.id, { index: 0, end: true })
        const read = (id, document) => ({ id, name: 'read_document', arguments: JSON.stringify({ document, start_line: 3, end_line: 3 }) })
        if (request.history.length) await new Promise(resolve => { window.__finishApprovedAgent = resolve })
        return request.history.length
          ? { text: '已读取批准的片段。', calls: [], output: [] }
          : { text: '', calls: [read('valid', 1), read('outside', 99)], output: [] }
      })
      const writing = new Writing(view => shell.setAI(view))
      window.__test.dispatch = async action => {
        if (action.type === 'ai-agent-approval-mode') writing.setAgentApprovalMode(action.mode)
        if (action.type === 'ai-agent-approval') writing.decideAgentApproval(action.id, action.allow)
        if (action.type === 'ai-context') writing.preview(action.scope, editor, 1, 1, '审批样稿.md')
        if (action.type === 'ai-send') await writing.send(action.intent, action.prompt, editor, 1, 1, { agent: action.agent })
        if (action.type === 'ai-retry') await writing.retry()
        if (action.type === 'ai-cancel') await writing.cancel()
      }
      await writing.load()
    })()`)
    await page.locator('[data-toggle="ai"]').click()
    await page.getByRole('button', { name: '智能体', exact: true }).click()
    const mode = page.getByRole('combobox', { name: '工具审批方式' })
    expect(await mode.textContent()).toBe('自动审核')
    await mode.click()
    await page.getByRole('option', { name: '请求批准' }).click()
    await expect.poll(() => mode.textContent()).toBe('请求批准')
    await page.getByRole('combobox', { name: '添加上下文' }).click()
    await page.getByRole('option', { name: '全文' }).click()
    const request = page.getByRole('region', { name: '智能体工具审批' })
    const send = page.getByRole('button', { name: '发送', exact: true })
    const input = page.getByLabel('AI 指令输入')
    await input.fill('读取第一段正文')
    await send.click()
    await request.getByText('审批样稿.md · 第 3–3 行').waitFor()
    expect(await request.locator('li').count()).toBe(1)
    expect(await page.evaluate('window.__agentApprovals.length')).toBe(1)
    expect(await page.evaluate('JSON.stringify(window.__agentApprovals)')).not.toContain('第一段正文。')
    await request.getByRole('button', { name: '批准本轮' }).click()
    const liveTrace = page.getByRole('log', { name: '本轮智能体活动' })
    await liveTrace.getByText('读取文档片段', { exact: true }).first().waitFor()
    expect(await page.getByText('已读取批准的片段。', { exact: true }).count()).toBe(0)
    await page.evaluate('window.__finishApprovedAgent()')
    await page.getByText('已读取批准的片段。', { exact: true }).waitFor()
    const results = await page.evaluate('window.__agentApprovals[1].history[0].results') as { id: string; error: boolean; content: string }[]
    expect(results).toMatchObject([{ id: 'valid', error: false }, { id: 'outside', error: true }])
    expect(results[0].content).toContain('第一段正文。')

    await input.fill('再读一遍')
    await send.click()
    await request.getByRole('button', { name: '拒绝本轮' }).click()
    await page.getByText('已拒绝本轮工具请求，智能体已停止').waitFor()
    expect(await page.evaluate('window.__agentApprovals.length')).toBe(3)
    await page.getByRole('button', { name: '重试上次请求' }).click()
    await request.waitFor()
    await page.getByRole('button', { name: '取消生成' }).click()
    await page.getByText('智能体已取消', { exact: true }).waitFor()
    expect(await request.isVisible()).toBe(false)
    expect(await page.evaluate('window.__agentApprovals.length')).toBe(4)
  }, 12000)

  it('提取待办只显示本轮核对过的事项，普通和智能体模式共用校验', async () => {
    await mountTestHarness()
    await page.evaluate(String.raw`(async () => {
      const { mockIPC } = await import('/node_modules/@tauri-apps/api/mocks.js')
      const { Writing } = await import('/src/ai.ts')
      const { shell, editor } = window.__test
      const endpoint = 'https://models.example.test/v1'
      const scope = 'fixture\n' + endpoint
      const archive = {
        conversations: [{ id: 'old', scope, title: '旧对话', summary: '', covered: 0, updated: 1,
          messages: [{ role: 'assistant', text: '- [ ] 上次会话的待办' }] }],
        selected: { [scope]: 'old' },
      }
      const requests = window.__actionRequests = []
      mockIPC(async (command, data) => {
        if (command === 'ai_settings') return {
          providers: [{ id: 'fixture', endpoint, protocol: 'chat', name: '测试模型', models: ['writer'], hasKey: false }],
          active: { providerId: 'fixture', model: 'writer' },
        }
        if (command === 'ai_conversations') return data?.value ? null : archive
        if (command !== 'ai_stream' && command !== 'ai_agent_turn') return null
        requests.push({ command, messages: data.messages ?? data.request.messages })
        if (command === 'ai_agent_turn') return { text: '[1]', calls: [], output: [] }
        const send = frame => window.__TAURI_INTERNALS__.runCallback(data.event.id, frame)
        send({ index: 0, message: { kind: 'delta', text: '[99,1' } })
        await new Promise(resolve => { window.__finishActions = resolve })
        send({ index: 1, message: { kind: 'delta', text: ',1]' } })
        send({ index: 2, message: { kind: 'done' } })
        send({ index: 3, end: true })
        return null
      })
      editor.setMarkdown('# 会议记录\n- [ ] 提交新报价\n- [x] 整理安装笔记\n\n## 已归档\n- [ ] 封装旧版海报')
      const writing = new Writing(view => shell.setAI(view))
      window.__test.dispatch = async action => {
        if (action.type === 'ai-send') await writing.send(action.intent, action.prompt, editor, 1, 1, { agent: action.agent })
        if (action.type === 'ai-context') writing.preview(action.scope, editor, 1, 1, '会议记录.md')
      }
      await writing.load()
    })()`)
    await page.locator('[data-toggle="ai"]').click()
    await page.getByRole('combobox', { name: '写作操作' }).click()
    await page.getByRole('option', { name: '提取待办' }).click()
    const attach = async () => {
      await page.getByRole('combobox', { name: '添加上下文' }).click()
      await page.getByRole('option', { name: '全文' }).click()
    }
    const send = page.getByRole('button', { name: '发送', exact: true })
    const composer = page.getByLabel('AI 指令输入')
    const replies = page.locator('.yy-ai-messages .yy-msg-assistant')
    await composer.fill('请根据以下材料提取待办。周五提交报价单。旧版海报已经归档。安装文档已完成。明天还需检查库存。')
    await send.click()
    await replies.last().getByText('明天还需检查库存', { exact: true }).waitFor()
    expect((await replies.last().locator('li').allTextContents()).map(text => text.trim()))
      .toEqual(['周五提交报价单', '明天还需检查库存'])
    expect(await page.evaluate('window.__actionRequests.length')).toBe(0)

    await attach()
    await send.click()
    await replies.last().getByText('提交新报价', { exact: true }).waitFor()
    expect(await page.evaluate('window.__actionRequests.length')).toBe(0)

    await composer.fill('只看报价相关的待办')
    await send.click()
    await expect.poll(() => page.evaluate('typeof window.__finishActions')).toBe('function')
    expect(await page.locator('.yy-ai-conversation').getByText('[99,1').count()).toBe(0)
    await page.evaluate('window.__finishActions()')
    await expect.poll(() => replies.count()).toBe(4)
    await replies.last().getByText('提交新报价', { exact: true }).waitFor()
    expect(await replies.last().locator('li').count()).toBe(1)
    expect(await replies.last().locator('input[type="checkbox"]').count()).toBe(1)
    const requests = () => page.evaluate('window.__actionRequests') as Promise<{ command: string; messages: { text: string }[] }[]>
    const [request] = await requests()
    expect(request.messages).toHaveLength(2)
    expect(request.messages.at(-1)?.text).toContain('1. 提交新报价')
    expect(request.messages.at(-1)?.text).not.toMatch(/安装笔记|旧版海报|上次会话/)

    await page.getByRole('button', { name: '智能体', exact: true }).click()
    await composer.fill('只看报价相关的待办')
    await send.click()
    await expect.poll(() => replies.count()).toBe(5)
    await replies.last().getByText('提交新报价', { exact: true }).waitFor()
    expect((await requests())[1].command).toBe('ai_agent_turn')
    expect(await replies.last().locator('li').count()).toBe(1)

    await page.evaluate("window.__test.editor.setMarkdown('- [x] 提交新报价\\n\\n## 已归档\\n- [ ] 上一期记录')")
    await attach()
    await send.click()
    await replies.last().getByText('没有找到明确的待办事项。', { exact: true }).waitFor()
    expect(await requests()).toHaveLength(2)
  }, 15000)

  it('AI 模型配置与提示词页面、上下文全文预览、流式会话和差异逐段应用', async () => {
    await mountTestHarness()

    const fullContextText = '第一行上下文\n' + '超长全文预览内容不会被截断。'.repeat(12)
    const settings: AiSettings = { providers: [
      { id: 'cloud', name: '云端写作', endpoint: 'https://api.example.com/v1/responses', protocol: 'responses', models: ['qwen-plus', 'qwen-long'], hasKey: true },
      { id: 'local', name: '本地推理', endpoint: 'http://localhost:11434/v1/chat/completions', protocol: 'chat', models: ['qwen-plus'], hasKey: false },
    ], active: { providerId: 'cloud', model: 'qwen-plus' } }
    await page.click('[data-toggle="ai"]')

    const composer = page.getByLabel('AI 指令输入')
    const send = page.getByRole('button', { name: '发送', exact: true })
    const singleLine = (await composer.boundingBox())!.height
    expect(await send.isEnabled()).toBe(false)
    await composer.fill('第一行\n第二行\n第三行\n第四行')
    expect((await composer.boundingBox())!.height).toBeGreaterThan(singleLine + 32)
    expect(await send.isEnabled()).toBe(true)
    await composer.fill('')
    expect((await composer.boundingBox())!.height).toBe(singleLine)

    const modelDialog = page.getByRole('dialog', { name: '模型配置' })
    await page.getByRole('button', { name: '模型配置', exact: true }).click()
    const protocols = modelDialog.getByRole('combobox', { name: 'API 协议' })
    expect(await protocols.evaluate(node => node.tagName)).toBe('BUTTON')
    await protocols.press('ArrowDown')
    expect(await page.getByRole('listbox', { name: 'API 协议' }).getByRole('option').count()).toBe(3)
    await protocols.press('Escape')
    expect(await modelDialog.isVisible()).toBe(true)
    expect(await protocols.getAttribute('aria-expanded')).toBe('false')
    await protocols.press('ArrowDown')
    await protocols.press('End')
    await protocols.press('Enter')
    expect(await protocols.textContent()).toContain('Responses')
    await modelDialog.getByLabel('供应商名称').fill('云端写作')
    await modelDialog.getByLabel('API 地址').fill('https://api.example.com/v1')
    await modelDialog.getByLabel('模型 ID 1').fill('qwen-plus')
    await modelDialog.getByRole('button', { name: '添加模型' }).click()
    await modelDialog.getByLabel('模型 ID 2').fill('qwen-long')
    await modelDialog.locator('input[type="password"]').fill('sk-test-123')
    await modelDialog.getByRole('button', { name: '保存配置' }).click()
    await modelDialog.getByRole('button', { name: '关闭', exact: true }).click()
    expect(await modelDialog.count()).toBe(0)

    await page.getByRole('button', { name: '默认提示词', exact: true }).click()
    const promptsDialog = page.getByRole('dialog', { name: '默认提示词' })
    const template = promptsDialog.getByLabel('提示词内容')
    expect(await promptsDialog.locator('.yy-ai-task-choice').count()).toBe(12)
    await promptsDialog.getByRole('button', { name: '改写', exact: true }).click()
    const defaultRewrite = await template.inputValue()
    expect(defaultRewrite).toContain('保留原有事实')
    await promptsDialog.getByText('预览完整提示词', { exact: true }).click()
    expect(await promptsDialog.getByLabel('完整提示词').textContent()).toContain('链接目标')
    await template.fill('保留专名，将段落缩为两句。')
    expect(await promptsDialog.getByLabel('完整提示词').textContent()).toContain('保留专名，将段落缩为两句。')
    await promptsDialog.getByRole('button', { name: '摘要', exact: true }).click()
    await promptsDialog.getByRole('button', { name: '改写', exact: true }).click()
    expect(await template.inputValue()).toBe('保留专名，将段落缩为两句。')
    await promptsDialog.getByRole('button', { name: '保存提示词' }).click()
    expect(await promptsDialog.count()).toBe(0)

    // Pick context scope & push full context + diff suggestion
    await page.getByRole('combobox', { name: '添加上下文' }).click()
    await page.getByRole('option', { name: '全文' }).click()
    expect(await page.locator('.yy-ai-pane select').count()).toBe(0)
    await page.evaluate(({ text, settings }) => {
      const { shell } = (window as unknown as Record<string, any>).__test
      shell.setAI({
        settings,
        prompts: { rewrite: '保留专名，将段落缩为两句。' },
        context: { scope: 'document', label: '设计稿.md', text },
        messages: [{ role: 'user', text: '请润色两处表述' }],
        stream: '正在输出建议…',
        pending: true,
        error: '',
        canRetry: false,
        suggestion: {
          id: 'sug-1',
          title: '润色两段正文',
          source: 'ai',
          hunks: 2,
          parts: [
            { kind: 'keep', text: '# 标题\n' },
            { kind: 'remove', text: '原始段落一', hunk: 0 },
            { kind: 'add', text: '润色段落一', hunk: 0 },
            { kind: 'keep', text: '\n间隔\n' },
            { kind: 'remove', text: '原始段落二', hunk: 1 },
            { kind: 'add', text: '润色段落二', hunk: 1 },
          ],
        },
      })
    }, { text: fullContextText, settings })

    expect(await page.getByLabel('上下文全文预览').textContent()).toBe(fullContextText)
    expect(await page.getByRole('combobox', { name: '切换模型' }).isEnabled()).toBe(false)

    // Cancel while pending
    await page.getByRole('button', { name: '取消生成' }).click()

    // Switch to retryable non-pending state, send a polish intent, and test per-hunk & all diff apply
    await page.evaluate(settings => {
      const { shell } = (window as unknown as Record<string, any>).__test
      shell.setAI({
        settings,
        prompts: { rewrite: '保留专名，将段落缩为两句。' },
        context: null,
        messages: [{ role: 'user', text: '润色' }],
        stream: '',
        pending: false,
        error: '',
        canRetry: true,
        suggestion: {
          id: 'sug-1',
          title: '润色两段正文',
          source: 'ai',
          hunks: 2,
          parts: [
            { kind: 'remove', text: '原始段落一', hunk: 0 },
            { kind: 'add', text: '润色段落一', hunk: 0 },
            { kind: 'remove', text: '原始段落二', hunk: 1 },
            { kind: 'add', text: '润色段落二', hunk: 1 },
          ],
        },
      })
    }, settings)

    await page.getByRole('button', { name: '默认提示词', exact: true }).click()
    await promptsDialog.getByRole('button', { name: '改写', exact: true }).click()
    expect(await template.inputValue()).toBe('保留专名，将段落缩为两句。')
    await promptsDialog.getByRole('button', { name: '恢复默认' }).click()
    expect(await template.inputValue()).toBe(defaultRewrite)
    await promptsDialog.getByRole('button', { name: '保存提示词' }).click()
    expect(await promptsDialog.count()).toBe(0)

    await page.getByRole('button', { name: '重试上次请求' }).click()
    const modelPicker = page.getByRole('combobox', { name: '切换模型' })
    expect(await modelPicker.textContent()).toBe('云端写作 · qwen-plus')
    await modelPicker.click()
    expect(await page.getByRole('option').count()).toBe(3)
    await page.getByRole('option', { name: /qwen-plus.*本地推理/ }).click()
    await page.getByRole('combobox', { name: '写作操作' }).click()
    expect(await page.getByRole('option').count()).toBe(12)
    expect(await page.getByRole('option', { name: '精简' }).count()).toBe(1)
    expect(await page.getByRole('option', { name: '提取待办' }).count()).toBe(1)
    await page.getByRole('option', { name: '翻译' }).click()
    await page.fill('.yy-ai-composer textarea', '翻译为英文')
    await page.click('.yy-ai-composer button[type="submit"]')

    // Apply single hunk #1, then apply all, then dismiss
    await page.click('[data-apply-hunk="1"]')
    await page.click('[data-suggestion-action="apply-all"]')
    await page.click('[data-suggestion-action="dismiss"]')

    const actions = await page.evaluate(() => (window as unknown as Record<string, any>).__test.actions)
    expect(actions).toContainEqual({
      type: 'ai-provider-save',
      provider: { id: expect.any(String), name: '云端写作', endpoint: 'https://api.example.com/v1', protocol: 'responses', models: ['qwen-plus', 'qwen-long'] },
      key: 'sk-test-123',
    })
    expect(actions).toContainEqual({ type: 'ai-model-select', selection: { providerId: 'local', model: 'qwen-plus' } })
    expect(actions).toContainEqual({ type: 'ai-prompts', prompts: { rewrite: '保留专名，将段落缩为两句。' } })
    expect(actions).toContainEqual({ type: 'ai-prompts', prompts: {} })
    expect(actions).toContainEqual({ type: 'ai-context', scope: 'document' })
    expect(actions).toContainEqual({ type: 'ai-cancel' })
    expect(actions).toContainEqual({ type: 'ai-retry' })
    expect(actions).toContainEqual({ type: 'ai-send', intent: 'translate', prompt: '翻译为英文' })
    expect(actions).toContainEqual({ type: 'suggestion-apply', id: 'sug-1', hunks: [1] })
    expect(actions).toContainEqual({ type: 'suggestion-apply', id: 'sug-1', hunks: [0, 1] })
    expect(actions).toContainEqual({ type: 'suggestion-dismiss', id: 'sug-1' })
  })

  it('桌面从文件菜单重开最近文档，跨启动保留记录并能移出失效项', async () => {
    const recent = {
      opened: 'C:\\项目\\新打开.md',
      first: 'D:\\项目\\方案.md',
      second: '/tmp/验收/方案.md',
      missing: '/tmp/验收/已移动.md',
    }
    const storageKey = 'qa-desktop-recent-files'
    const start = async () => {
      await page.goto(baseUrl + '/__ui_harness__')
      await page.evaluate(`(async () => {
        const { mockIPC, mockWindows } = await import('/node_modules/@tauri-apps/api/mocks.js')
        const paths = ${JSON.stringify(recent)}
        const key = ${JSON.stringify(storageKey)}
        const history = () => JSON.parse(localStorage.getItem(key) ?? '[]')
        mockWindows('main')
        mockIPC((cmd, args) => {
          switch (cmd) {
            case 'settings_load': return { recent: history(), animations: false }
            case 'theme_list': case 'plugin_list': case 'typora_theme_paths': return []
            case 'ai_settings': return { providers: [], active: null }
            case 'plugin:dialog|open': return [paths.opened]
            case 'document_window_request': {
              window.__recentReady = true
              return null
            }
            case 'open_document': {
              if (args.path === paths.missing) throw new Error('文件已移动')
              const name = args.path.split(/[\\\\/]/).at(-1)
              return { path: args.path, name, text: '# ' + name, version: '1', bom: false }
            }
            case 'document_version': return '1'
            case 'settings_recent': {
              const files = history().filter(path => path !== args.path)
              if (!args.forget) files.unshift(args.path)
              localStorage.setItem(key, JSON.stringify(files))
              return files
            }
            default: return null
          }
        }, { shouldMockEvents: true })
        await import('/src/main.ts')
      })()`)
      await expect.poll(() => page.evaluate('window.__recentReady')).toBe(true)
    }
    await page.goto(baseUrl + '/__ui_harness__')
    await page.evaluate(({ key, files }) => localStorage.setItem(key, JSON.stringify(files)), {
      key: storageKey, files: [recent.first, recent.second, recent.missing],
    })
    try {
      const fileMenu = page.getByRole('menuitem', { name: '文件', exact: true })
      const historyMenu = page.getByRole('menu', { name: '最近打开', exact: true })
      const showRecent = async () => {
        await fileMenu.click()
        await page.getByRole('menuitem', { name: '最近打开', exact: true }).press('ArrowRight')
        await historyMenu.waitFor()
      }
      await start()
      await showRecent()
      const items = historyMenu.getByRole('menuitem')
      await expect.poll(() => items.evaluateAll(rows => rows.map(row => row.getAttribute('title')))).toEqual([
        recent.first, recent.second, recent.missing,
      ])
      expect(await items.first().evaluate(item => item === document.activeElement)).toBe(true)
      await items.first().press('ArrowLeft')
      await page.getByRole('menuitem', { name: /^打开文件…/ }).click()
      await expect.poll(() => page.locator('#write').innerText()).toContain('新打开.md')
      await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key)!)[0], storageKey)).toBe(recent.opened)

      await start()
      await showRecent()
      await expect.poll(() => items.first().getAttribute('title')).toBe(recent.opened)
      await historyMenu.getByRole('menuitem', { name: '方案.md /tmp/验收/', exact: true }).click()
      await expect.poll(() => page.locator('#write').innerText()).toContain('方案.md')
      await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key)!)[0], storageKey)).toBe(recent.second)

      await showRecent()
      await historyMenu.getByRole('menuitem', { name: /已移动\.md/ }).click()
      const unavailable = page.getByRole('dialog', { name: '无法打开最近文件' })
      await unavailable.getByRole('button', { name: '移出记录' }).click()
      await unavailable.waitFor({ state: 'hidden' })
      await showRecent()
      await expect.poll(() => items.evaluateAll(rows => rows.map(row => row.getAttribute('title')))).toEqual([
        recent.second, recent.opened, recent.first,
      ])
    } finally {
      await page.evaluate(key => localStorage.removeItem(key), storageKey)
    }
  }, 15000)

  it('软件更新从帮助菜单进入，支持签名更新和 DEB 应用内下载', async () => {
    const api = 'https://api.github.com/repos/Lw5959/inkletter-markdown/releases/latest'
    await page.route(api, route => route.abort())
    try {
      await page.goto(baseUrl + '/__ui_harness__')
      await page.evaluate(`(async () => {
        const { mockIPC, mockWindows } = await import('/node_modules/@tauri-apps/api/mocks.js')
        const test = window.__updates = { checks: [], writes: [], operations: [], package: false, ready: false }
        test.release = { version: '9.0.1', notes: ${JSON.stringify([
          '## 桌面发布说明', '', '- **改进排版**与 `latest.json`',
          '- [查看发行版](https://example.invalid/releases)', '', '<b>原始 HTML</b>',
        ].join('\n'))} }
        mockWindows('main')
        mockIPC((cmd, args) => {
          switch (cmd) {
            case 'plugin:app|version': return '0.2.5'
            case 'plugin:dialog|save': return args.options?.defaultPath?.endsWith('.deb') ? '/tmp/页屿更新.deb' : '/tmp/页屿更新测试.md'
            case 'theme_list': case 'plugin_list': case 'typora_theme_paths': return []
            case 'ai_settings': return { providers: [], active: null }
            case 'document_window_request': test.ready = true; return null
            case 'document_version': return test.writes.length ? '1' : null
            case 'save_document':
              test.operations.push('save')
              test.writes.push(args.text)
              return { ...args, version: '1', name: '页屿更新测试.md' }
            case 'save_recovery': if (!args.recovery) test.operations.push('checkpoint'); return
            case 'update_package': return test.package
            case 'update_check_package':
              test.packageSource = args.source
              return { version: '9.0.1', notes: 'DEB 发布说明' }
            case 'update_download_package': {
              test.downloadedVersion = args.version
              test.downloadedSource = args.source
              const send = event => window.__TAURI_INTERNALS__.runCallback(args.progress.id, event)
              send({ index: 0, message: { kind: 'download', downloaded: 524288, total: 1048576 } })
              return new Promise(resolve => {
                test.finishDownload = () => {
                  send({ index: 1, message: { kind: 'verify' } })
                  send({ index: 2, end: true })
                  resolve()
                }
              })
            }
            case 'update_open_package': test.openedVersion = args.version; return 'save'
            case 'update_save_package': test.savedPackage = args; return
            case 'update_check': return new Promise((resolve, reject) => test.checks.push({ source: args.source, resolve, reject }))
            case 'update_install': {
              test.operations.push('install')
              test.installedVersion = args.version
              let index = 0
              const send = data => window.__TAURI_INTERNALS__.runCallback(args.progress.id, { index: index++, ...data })
              test.progress = message => send({ message })
              return new Promise((_, reject) => {
                test.failInstall = () => { send({ end: true }); reject('https://example.invalid/?token=fixture-secret') }
              })
            }
            case 'visit_link': test.visited = args.url; return
            default: return null
          }
        }, { shouldMockEvents: true })
        await import('/src/main.ts')
      })()`)
      await expect.poll(() => page.evaluate('window.__updates.ready')).toBe(true)
      const dialog = page.getByRole('dialog', { name: '软件更新' })
      const openUpdate = async (count: number) => {
        await page.getByRole('menuitem', { name: '帮助', exact: true }).click()
        await page.getByRole('menuitem', { name: '检查更新…', exact: true }).click()
        await expect.poll(() => page.evaluate('window.__updates.checks.length')).toBe(count)
      }
      await openUpdate(1)
      expect(await page.evaluate('window.__updates.checks[0].source')).toBe('auto')
      await dialog.getByText('当前版本 0.2.5').waitFor()
      await dialog.getByText('正在检查更新…').waitFor()
      const box = (await dialog.boundingBox())!
      const viewport = page.viewportSize()!
      expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThan(2)
      expect(Math.abs(box.y + box.height / 2 - viewport.height / 2)).toBeLessThan(5)
      await dialog.getByRole('button', { name: '关闭' }).click()
      expect(await page.getByRole('menuitem', { name: '帮助', exact: true }).evaluate(el => document.activeElement === el)).toBe(true)
      await openUpdate(2)
      await page.evaluate('window.__updates.checks[0].resolve({ version: "8.0.0", notes: "旧结果" })')
      await dialog.getByText('正在检查更新…').waitFor()
      expect(await dialog.getByText('旧结果').count()).toBe(0)
      await page.evaluate('window.__updates.checks[1].resolve(null)')
      await dialog.getByText('已是最新版本').waitFor()
      await dialog.getByRole('button', { name: '关闭' }).click()

      await page.locator('.cm-content').click()
      await page.keyboard.insertText('更新前保存的笔记')
      await openUpdate(3)
      await page.evaluate('window.__updates.checks[2].reject("网络错误")')
      await dialog.getByText('检查更新失败').waitFor()
      await dialog.getByRole('button', { name: '重试' }).click()
      await expect.poll(() => page.evaluate('window.__updates.checks.length')).toBe(4)
      await page.evaluate(() => {
        const update = Reflect.get(window, '__updates')
        update.release.notes += '\n\n' + '用于验证滚动和按钮位置的长发布说明。\n\n'.repeat(30)
      })
      await page.setViewportSize({ width: 460, height: 380 })
      await page.evaluate('window.__updates.checks[3].resolve(window.__updates.release)')
      const notes = dialog.getByRole('region', { name: '发布说明' })
      await notes.getByRole('heading', { name: '桌面发布说明' }).waitFor()
      const geometry = await dialog.evaluate(panel => {
        const body = panel.querySelector<HTMLElement>('.yy-update-body')!
        const checkbox = panel.querySelector<HTMLInputElement>('.yy-update-automatic input')!
        const actions = panel.querySelector<HTMLElement>('.app-dialog-actions')!
        const start = actions.getBoundingClientRect()
        body.scrollTop = body.scrollHeight
        const end = actions.getBoundingClientRect()
        const style = (element: Element) => ({
          width: getComputedStyle(element, '::-webkit-scrollbar').width,
          thumb: getComputedStyle(element, '::-webkit-scrollbar-thumb').backgroundColor,
          track: getComputedStyle(element, '::-webkit-scrollbar-track').backgroundColor,
        })
        return { checkbox: checkbox.getBoundingClientRect().height, label: checkbox.parentElement!.getBoundingClientRect().height,
          scroll: body.scrollTop, outerOverflow: panel.scrollHeight - panel.clientHeight, actionBottom: end.bottom,
          stationary: start.top === end.top, bodyBar: style(body), editorBar: style(document.querySelector('.yy-paper')!) }
      })
      expect(geometry.checkbox).toBe(16)
      expect(geometry.label).toBeLessThanOrEqual(24)
      expect(geometry.scroll).toBeGreaterThan(0)
      expect(geometry.outerOverflow).toBeLessThanOrEqual(1)
      expect(geometry.actionBottom).toBeLessThanOrEqual(380)
      expect(geometry.stationary).toBe(true)
      expect(geometry.bodyBar.width).toBe('8px')
      expect(geometry.bodyBar).toEqual(geometry.editorBar)
      await page.setViewportSize(viewport)
      expect(await notes.getByRole('listitem').count()).toBe(2)
      expect(await notes.locator('strong').textContent()).toBe('改进排版')
      expect(await notes.locator('code').textContent()).toBe('latest.json')
      await notes.getByText('<b>原始 HTML</b>', { exact: true }).waitFor()
      expect(await notes.locator('b').count()).toBe(0)
      expect(await page.evaluate('window.__updates.visited')).toBeUndefined()
      await notes.getByRole('link', { name: '查看发行版' }).click()
      expect(await page.evaluate('window.__updates.visited')).toBe('https://example.invalid/releases')
      const install = dialog.getByRole('button', { name: '安装更新' })
      const guard = page.locator('.app-dialog').filter({ has: page.getByRole('heading', { name: '未保存的编辑' }) })
      await install.click()
      await guard.getByRole('button', { name: '继续编辑' }).click()
      await dialog.waitFor({ state: 'hidden' })
      expect(await page.evaluate('window.__updates.installedVersion')).toBeUndefined()

      await openUpdate(5)
      await page.evaluate('window.__updates.checks[4].resolve(window.__updates.release)')
      await install.click()
      await guard.getByRole('button', { name: '保存', exact: true }).click()
      await expect.poll(() => page.evaluate('window.__updates.installedVersion')).toBe('9.0.1')
      expect(await page.evaluate('window.__updates.writes')).toEqual(['更新前保存的笔记'])
      expect(await page.evaluate('window.__updates.operations.slice(-2)')).toEqual(['checkpoint', 'install'])
      expect(await dialog.getByRole('button', { name: '关闭' }).isEnabled()).toBe(false)

      const progress = dialog.getByRole('progressbar', { name: '下载进度' })
      await page.evaluate('window.__updates.progress({ kind: "download", downloaded: 16, total: null })')
      await dialog.getByText('已下载 16 B').waitFor()
      expect(await progress.getAttribute('value')).toBeNull()
      await page.evaluate('window.__updates.progress({ kind: "download", downloaded: 524288, total: 1048576 })')
      await dialog.getByText('512.0 KiB / 1.0 MiB · 50%').waitFor()
      expect(await progress.getAttribute('value')).toBe('524288')
      await page.evaluate('window.__updates.progress({ kind: "install" })')
      await dialog.getByText('正在校验签名并安装…').waitFor()
      await page.evaluate('window.__updates.failInstall()')
      await dialog.getByText('更新未完成').waitFor()
      expect(await dialog.innerText()).not.toContain('fixture-secret')

      await page.evaluate('window.__updates.package = true')
      await dialog.getByRole('button', { name: 'Gitee', exact: true }).click()
      await dialog.getByRole('button', { name: '下载更新' }).click()
      await dialog.getByText('512.0 KiB / 1.0 MiB · 50%').waitFor()
      expect(await page.evaluate('window.__updates.downloadedVersion')).toBe('9.0.1')
      expect(await page.evaluate('window.__updates.packageSource')).toBe('gitee')
      expect(await page.evaluate('window.__updates.downloadedSource')).toBe('gitee')
      expect(await dialog.getByRole('button', { name: '打开安装包' }).count()).toBe(0)
      await page.evaluate('window.__updates.finishDownload()')
      await dialog.getByText('安装包已校验，可以开始安装。').waitFor()
      await dialog.getByRole('button', { name: '打开安装包' }).click()
      await dialog.getByRole('button', { name: '保存安装包' }).click()
      await dialog.getByText('安装包已保存').waitFor()
      expect(await page.evaluate('window.__updates.openedVersion')).toBe('9.0.1')
      expect(await page.evaluate('window.__updates.savedPackage')).toEqual({ version: '9.0.1', path: '/tmp/页屿更新.deb' })
      expect(await page.evaluate('window.__updates.visited')).toBe('https://example.invalid/releases')
      expect(await progress.count()).toBe(0)
      await dialog.getByRole('button', { name: '关闭' }).click()
      await page.getByRole('menuitem', { name: '帮助', exact: true }).click()
      await page.getByRole('menuitem', { name: '检查更新…', exact: true }).click()
      expect(await dialog.getByRole('button', { name: 'Gitee', exact: true }).getAttribute('aria-pressed')).toBe('true')
      await dialog.getByRole('button', { name: 'GitHub', exact: true }).click()
      await expect.poll(() => page.evaluate('window.__updates.packageSource')).toBe('github')
      await dialog.getByRole('button', { name: '关闭' }).click()
      await page.evaluate('localStorage.removeItem("inkletter.update.source.v1")')
    } finally {
      await page.unroute(api)
    }
  }, 15000)

  it('Android 从首页手动打开文档，工具使用独立页面并支持系统返回', async () => {
    await page.setViewportSize({ width: 390, height: 736 })
    const updates = 'https://api.github.com/repos/Lw5959/inkletter-markdown/releases/latest'
    try {
      await page.route(updates, route => route.abort())
      await page.goto(`${baseUrl}/__ui_harness__`)
      await page.evaluate(`(async () => {
        const { mockIPC } = await import('/node_modules/@tauri-apps/api/mocks.js')
        const path = 'content://qa/document/01'
        const document = { uri: path, name: '移动笔记.md', text: '# 标题\\r\\n\\r\\n正文\\n', bom: true, version: '1', writable: true }
        const writes = []
        const reads = []
        const installed = []
        const modelRequests = []
        const markets = window.__mobileMarkets = []
        const bundled = { id: 'table-format', name: '表格排版', version: '1.0.0', apiVersion: 1, sha256: 'a'.repeat(64),
          description: '整理表格', author: '页屿', license: 'MIT' }
        const builtins = () => ({ name: '内置插件', source: null, plugins: [{ ...bundled,
          availability: installed.length ? 'installed' : 'install', installedVersion: installed[0]?.version ?? null }] })
        let picks = 0
        const updateOps = window.__mobileUpdate = []
        let installerOpens = 0
        mockIPC((cmd, payload) => {
          if (cmd === 'android_pick') { picks++; return path }
          if (cmd === 'android_read') { reads.push(payload.uri); return document }
          if (cmd === 'android_write') { writes.push(payload); return { ...document, text: payload.text, version: '2' } }
          if (cmd === 'android_load_session') return { uri: 'content://qa/last-note', theme: 'default', animations: true, mode: 'live',
            services: { marketSource: 'https://lw5959.github.io/yeyu-plugin-market/index.json' } }
          if (cmd === 'android_insets') return { top: 26, bottom: 10, left: 0, right: 0 }
          if (cmd === 'plugin:app|version') return '0.2.8'
          if (cmd === 'update_check_package') return { version: '0.2.14', notes: '## 应用内更新\\n\\n1. **更新说明支持 Markdown**' }
          if (cmd === 'update_download_package') {
            updateOps.push('下载 ' + payload.version)
            const send = event => window.__TAURI_INTERNALS__.runCallback(payload.progress.id, event)
            send({ index: 0, message: { kind: 'download', downloaded: 1024, total: 2048 } })
            return new Promise(resolve => { window.__finishMobileDownload = () => {
              send({ index: 1, message: { kind: 'verify' } })
              send({ index: 2, end: true })
              resolve()
            } })
          }
          if (cmd === 'update_open_package') {
            updateOps.push('安装 ' + payload.version)
            return installerOpens++ === 0 ? 'permission' : 'installer'
          }
          if (cmd === 'visit_link' || cmd === 'android_open_update') updateOps.push('打开浏览器')
          if (cmd === 'ai_settings') return { providers: [], active: null }
          if (cmd === 'ai_list_models') { modelRequests.push(payload.request); return [{ id: 'local-edit', metadata: {} }] }
          if (cmd === 'plugin_list') return installed
          if (cmd === 'plugin_market_list') {
            if (!payload.source) return builtins()
            markets.push(payload.source)
            return { name: '墨笺插件市场', source: payload.source, plugins: [
              { ...bundled, availability: 'install' },
              { ...bundled, id: 'toc', name: '文档目录', description: '生成标题大纲', availability: 'install' },
            ] }
          }
          if (cmd === 'plugin_market_install' && payload.source === null && payload.id === bundled.id && payload.sha256 === bundled.sha256) {
            installed.push({ id: bundled.id, name: bundled.name, version: bundled.version, enabled: false, commands: [] })
            return { installed, catalog: builtins() }
          }
          return null
        })
        window.__mobileWrites = writes
        window.__mobileModelRequests = modelRequests
        window.__mobileStartup = () => ({ picks, reads })
        await import('/src/mobile.ts')
      })()`)
      await expect.poll(() => page.evaluate('window.__mobileStartup()')).toEqual({ picks: 0, reads: [] })
      expect(await page.locator('.yy-paper').isVisible()).toBe(false)
      expect(await page.getByRole('button', { name: '新建 Markdown' }).isVisible()).toBe(true)
      const open = page.getByRole('button', { name: '打开文件' })
      expect((await open.boundingBox())!.width).toBeGreaterThanOrEqual(44)
      await open.click()
      await page.getByRole('heading', { name: '移动笔记.md' }).waitFor()
      await page.getByRole('button', { name: '源码', exact: true }).click()
      expect(await page.locator('#write').getAttribute('data-mode')).toBe('source')
      await page.locator('.cm-content .cm-line').last().click()
      await page.keyboard.insertText('Android')
      await page.setViewportSize({ width: 390, height: 218 })
      await expect.poll(() => page.evaluate(() => {
        const paper = document.querySelector('.yy-paper')!
        const selection = document.getSelection()!
        const range = selection.getRangeAt(0).getBoundingClientRect()
        const focus = selection.focusNode
        const element = focus instanceof Element ? focus : focus?.parentElement
        const caret = range.height ? range : element?.closest('.cm-line')?.getBoundingClientRect()
        const visible = paper.getBoundingClientRect()
        return !!caret && paper.scrollTop > 0 && caret.top >= visible.top - 1 && caret.bottom <= visible.bottom + 1
      })).toBe(true)
      await page.setViewportSize({ width: 390, height: 736 })
      await page.getByRole('button', { name: '保存文档' }).click()
      await expect.poll(() => page.evaluate(() => ((window as unknown as Record<string, any>).__mobileWrites).length)).toBe(1)
      const [saved] = await page.evaluate(() => (window as unknown as Record<string, any>).__mobileWrites)
      expect(saved).toMatchObject({ uri: 'content://qa/document/01', bom: true, expected: '1' })
      expect(saved.text).toBe('# 标题\r\n\r\n正文\nAndroid')

      await page.getByRole('button', { name: '文档主题', exact: true }).click()
      const themePage = page.getByRole('region', { name: '文档主题' })
      const themeTitle = themePage.getByRole('heading', { name: '文档主题' })
      expect((await themeTitle.boundingBox())!.y).toBeGreaterThanOrEqual(26)
      await themePage.getByRole('button', { name: '返回', exact: true }).click()

      await page.setViewportSize({ width: 820, height: 420 })
      await page.getByRole('button', { name: '文档主题', exact: true }).click()
      const box = (await themePage.boundingBox())!
      expect(box.y + box.height).toBeLessThanOrEqual(420)
      await themePage.getByRole('button', { name: '石墨' }).click()
      expect(await page.locator('html').getAttribute('data-inkletter-appearance')).toBe('dark')

      await page.getByRole('button', { name: '文档主题', exact: true }).click()
      const more = page.getByRole('button', { name: '更多操作' })
      const menu = page.getByRole('region', { name: '文档操作' })
      const back = () => page.evaluate(() => window.dispatchEvent(new Event('inkletter:android-back', { cancelable: true })))
      expect(await themePage.getByRole('button', { name: '石墨' }).getAttribute('aria-pressed')).toBe('true')
      expect(await back()).toBe(false)
      await themePage.waitFor({ state: 'hidden' })
      await more.click()
      await menu.getByRole('button', { name: 'AI 写作', exact: true }).click()
      const writing = page.getByRole('region', { name: 'AI 写作助手' })
      await writing.getByRole('button', { name: '模型配置', exact: true }).click()
      const models = page.getByRole('region', { name: '模型配置', exact: true })
      await models.waitFor()
      await models.getByLabel('API 地址').fill('http://192.0.2.10:8080/v1')
      await models.getByRole('button', { name: '获取模型' }).click()
      await models.getByRole('checkbox', { name: 'local-edit' }).check()
      await models.getByRole('button', { name: '添加所选' }).click()
      expect(await models.getByLabel('模型 ID 1').inputValue()).toBe('local-edit')
      expect(await page.evaluate('window.__mobileModelRequests[0]')).toMatchObject({
        endpoint: 'http://192.0.2.10:8080/v1', protocol: 'chat',
      })
      await back()
      await models.waitFor({ state: 'hidden' })
      expect(await writing.isVisible()).toBe(true)
      await writing.getByRole('button', { name: '默认提示词', exact: true }).click()
      const prompts = page.getByRole('region', { name: '默认提示词', exact: true })
      await prompts.getByRole('button', { name: '返回' }).click()
      await back()
      await writing.waitFor({ state: 'hidden' })

      await menu.getByRole('button', { name: 'MCP 工具', exact: true }).click()
      const protocol = page.getByRole('region', { name: 'MCP 连接与工具' })
      await protocol.getByRole('button', { name: '添加服务' }).click()
      expect(await protocol.getByRole('textbox', { name: '远端 HTTP 地址 (URL)' }).isVisible()).toBe(true)
      expect(await protocol.getByRole('button', { name: '授权工作区' }).count()).toBe(0)
      await protocol.getByRole('button', { name: '返回' }).click()

      await page.setViewportSize({ width: 390, height: 736 })
      await menu.getByRole('button', { name: '插件市场', exact: true }).click()
      const plugins = page.getByRole('region', { name: '插件管理', exact: true })
      await expect.poll(() => page.evaluate('window.__mobileMarkets')).toEqual([
        'https://lw5959.github.io/inkletter-plugin-market/index.json',
      ])
      const directory = plugins.getByRole('region', { name: '插件目录' })
      const columns = () => directory.evaluate(list => getComputedStyle(list).gridTemplateColumns.split(' ').length)
      await directory.getByRole('article', { name: '文档目录' }).waitFor()
      expect(await columns()).toBe(1)
      await page.setViewportSize({ width: 820, height: 736 })
      await expect.poll(columns).toBe(2)
      const search = plugins.getByRole('searchbox', { name: '搜索插件' })
      await search.fill('大纲')
      await expect.poll(() => directory.getByRole('article').count()).toBe(1)
      expect(await plugins.getByText('1 / 2 个插件', { exact: true }).isVisible()).toBe(true)
      await search.fill('')
      const market = plugins.getByRole('button', { name: '内置插件', exact: true })
      await market.click()
      expect(await market.getAttribute('aria-pressed')).toBe('true')
      expect(await plugins.getByRole('group', { name: '插件页面' }).getByRole('button').allTextContents()).toEqual(['在线市场', '内置插件', '已安装'])
      expect(await page.locator('dialog[open], .yy-modal-backdrop').count()).toBe(0)
      expect(await plugins.getByRole('heading', { name: '插件管理', exact: true }).count()).toBe(1)
      expect(await plugins.getByRole('searchbox', { name: '搜索插件' }).evaluate(input => input === document.activeElement)).toBe(false)
      const tablePlugin = plugins.getByRole('article', { name: '表格排版' })
      await tablePlugin.getByRole('button', { name: '安装', exact: true }).click()
      await tablePlugin.getByRole('button', { name: '已安装', exact: true }).click()
      await tablePlugin.getByRole('button', { name: '启用', exact: true }).waitFor()
      expect(await back()).toBe(false)
      await plugins.waitFor({ state: 'hidden' })
      await menu.getByRole('button', { name: '检查更新', exact: true }).click()
      const update = page.getByRole('region', { name: '软件更新' })
      await update.getByRole('heading', { name: '应用内更新' }).waitFor()
      expect(await update.locator('.yy-update-notes-body ol strong').textContent()).toBe('更新说明支持 Markdown')
      await update.getByRole('button', { name: '下载更新' }).click()
      await update.getByText('1.0 KiB / 2.0 KiB · 50%').waitFor()
      await page.evaluate('window.__finishMobileDownload()')
      const install = update.getByRole('button', { name: '安装更新' })
      await install.click()
      await update.getByText('需要安装授权').waitFor()
      await install.click()
      await update.getByText('已打开安装包').waitFor()
      expect(await page.evaluate('window.__mobileUpdate')).toEqual(['下载 0.2.14', '安装 0.2.14', '安装 0.2.14'])
      expect(await page.locator('dialog[open], .yy-modal-backdrop').count()).toBe(0)
      await back()
      await update.waitFor({ state: 'hidden' })
      await menu.getByRole('button', { name: '返回' }).click()
      expect(await page.getByRole('heading', { name: '移动笔记.md' }).isVisible()).toBe(true)
      expect(await page.locator('.cm-content').innerText()).toContain('Android')
    } finally {
      await page.unroute(updates)
      await page.setViewportSize({ width: 1360, height: 860 })
    }
  }, 15000)

  it('Android 平板模型配置横竖屏对齐，分屏自动改单列并保持保存入口', async () => {
    const tablet = await browser.newPage({ viewport: { width: 1280, height: 854 }, deviceScaleFactor: 1.5, isMobile: true, hasTouch: true })
    await tablet.emulateMedia({ reducedMotion: 'reduce' })
    try {
      await tablet.addInitScript(() => {
        const native = window as unknown as Record<string, unknown>
        const provider = { id: 'local', name: '本地写作', endpoint: 'http://192.0.2.10:8080/v1',
          protocol: 'chat', models: Array.from({ length: 8 }, (_, index) => 'local-' + (index + 1)), hasKey: false }
        native.__TAURI_INTERNALS__ = { invoke: async (cmd: string) => {
          if (cmd === 'android_insets') return { top: 24, bottom: 16, left: 20, right: 12 }
          if (cmd === 'ai_settings') return { providers: [provider], active: { providerId: 'local', model: 'local-1' } }
          return null
        } }
      })
      await tablet.goto(baseUrl + '/mobile.html')
      await tablet.getByRole('button', { name: '更多操作', exact: true }).click()
      await tablet.getByRole('button', { name: 'AI 写作', exact: true }).click()
      const writing = tablet.getByRole('region', { name: 'AI 写作助手' })
      await writing.getByRole('button', { name: '模型配置', exact: true }).click()
      const modelPage = tablet.getByRole('region', { name: '模型配置', exact: true })
      const footer = modelPage.locator('footer')
      const providerName = modelPage.getByLabel('供应商名称')
      await providerName.fill('平板编辑草稿')

      for (const { width, height, columns } of [
        { width: 1280, height: 854, columns: 2 },
        { width: 820, height: 1100, columns: 2 },
        { width: 540, height: 700, columns: 1 },
        { width: 390, height: 760, columns: 1 },
        { width: 820, height: 320, columns: 2 },
      ]) {
        await tablet.setViewportSize({ width, height })
        await expect.poll(async () => {
          const rect = await footer.boundingBox()
          return rect && Math.round(rect.y + rect.height)
        }).toBe(height - 16)
        const layout = await modelPage.evaluate(section => {
          const bounds = (selector: string) => section.querySelector(selector)!.getBoundingClientRect()
          const fields = section.querySelector<HTMLElement>('.yy-ai-settings-fields')!
          const form = bounds('.yy-ai-settings')
          const grid = bounds('.yy-ai-catalog')
          const editor = bounds('.yy-ai-provider-editor')
          const nav = bounds('.yy-ai-provider-nav')
          return { form: form.toJSON(), grid: grid.toJSON(), editor: editor.toJSON(), nav: nav.toJSON(),
            inputHeight: bounds('[name="provider-name"]').height, contentHeight: fields.clientHeight,
            overflow: fields.scrollWidth - fields.clientWidth, pageScroll: bounds('.yy-tool-page-body').height - form.height }
        })
        expect(layout.form.left).toBe(20)
        expect(layout.form.right).toBe(width - 12)
        expect(Math.abs(layout.grid.left + layout.grid.right - layout.form.left - layout.form.right)).toBeLessThan(2)
        expect(layout.overflow).toBeLessThanOrEqual(1)
        expect(Math.abs(layout.pageScroll)).toBeLessThan(2)
        expect(layout.inputHeight).toBeGreaterThanOrEqual(44)
        expect(await providerName.inputValue()).toBe('平板编辑草稿')
        if (columns === 2) {
          expect(layout.editor.left).toBeGreaterThan(layout.nav.right)
          expect(layout.grid.width).toBeGreaterThan(width - 240)
        } else {
          expect(layout.editor.left).toBe(layout.nav.left)
          expect(layout.editor.top).toBeGreaterThan(layout.nav.bottom)
        }
        expect(layout.contentHeight).toBeGreaterThan(100)
      }
      await modelPage.getByLabel('模型 ID 8', { exact: true }).scrollIntoViewIfNeeded()
      expect(await modelPage.locator('.yy-ai-settings-fields').evaluate(fields => fields.scrollTop)).toBeGreaterThan(0)
      expect(await modelPage.locator('.yy-tool-page-body').evaluate(body => body.scrollTop)).toBe(0)
      expect((await modelPage.getByRole('button', { name: '保存配置' }).boundingBox())!.height).toBeGreaterThanOrEqual(44)
      await tablet.setViewportSize({ width: 1280, height: 854 })
      await modelPage.getByRole('button', { name: '返回' }).click()
      await writing.getByRole('button', { name: '默认提示词' }).click()
      const prompts = tablet.getByRole('region', { name: '默认提示词' })
      const promptGrid = (await prompts.locator('.yy-ai-prompt-settings').boundingBox())!
      expect(promptGrid.width).toBeGreaterThan(1040)
      await prompts.getByRole('button', { name: '保存提示词' }).waitFor()
    } finally {
      await tablet.close()
    }
  }, 15000)

  it('Android 按斜杠选用内置技能，导入 SKILL.md 后重启仍可使用', async () => {
    const phone = await browser.newPage({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true })
    phone.setDefaultTimeout(5000)
    try {
      await phone.addInitScript(() => {
        const native = window as unknown as Record<string, any>
        const note = 'content://qa/document/notes'
        const skill = 'content://qa/skill/SKILL.md'
        const requests: { role: string; text: string }[][] = []
        const channels = new Map<number, (frame: unknown) => void>()
        let callback = 0
        native.__skillRequests = requests
        native.__TAURI_INTERNALS__ = {
          transformCallback(fn: (frame: unknown) => void) { channels.set(++callback, fn); return callback },
          unregisterCallback(id: number) { channels.delete(id) },
          async invoke(cmd: string, payload: any) {
            if (cmd === 'android_pick') return note
            if (cmd === 'android_pick_many') return [skill]
            if (cmd === 'android_read') return payload.uri === skill
              ? { uri: skill, name: 'SKILL.md', text: '\uFEFF---\r\nname: release-review\r\ndescription: >\r\n  核对发布稿的事实\r\n  和验收记录。\r\n---\r\n只能使用已经确认的发布编号。\r\n', bom: true, version: '1', writable: false }
              : { uri: note, name: '会议材料.md', text: '# 会议材料\n\n决定从下周开始试行。', bom: false, version: '1', writable: true }
            if (cmd === 'android_load_session') return JSON.parse(localStorage.getItem('skill-session') ?? 'null')
            if (cmd === 'android_save_session') localStorage.setItem('skill-session', JSON.stringify(payload.session))
            if (cmd === 'ai_settings') return {
              providers: [{ id: 'fixture', name: '写作模型', endpoint: 'https://agent.example.test/v1', protocol: 'chat', models: ['write'], hasKey: false }],
              active: { providerId: 'fixture', model: 'write' },
            }
            if (cmd === 'ai_stream') {
              requests.push(structuredClone(payload.messages))
              const send = channels.get(payload.event.id)
              send?.({ index: 0, message: { kind: 'delta', text: '已整理材料。' } })
              send?.({ index: 1, message: { kind: 'done' } })
              send?.({ index: 2, end: true })
            }
            return null
          },
        }
      })
      const openAi = async () => {
        await phone.getByRole('button', { name: '打开文件', exact: true }).tap()
        await phone.getByRole('heading', { name: '会议材料.md' }).waitFor()
        await phone.getByRole('button', { name: '更多操作' }).tap()
        await phone.getByRole('button', { name: 'AI 写作', exact: true }).tap()
        await phone.getByRole('combobox', { name: '切换模型' }).waitFor()
      }
      const writing = phone.getByRole('region', { name: 'AI 写作助手' })
      const input = writing.getByLabel('AI 指令输入')
      const library = phone.getByRole('region', { name: '写作技能' })
      await phone.goto(baseUrl + '/mobile.html')
      await openAi()
      await input.fill('/skills')
      await phone.getByRole('option', { name: /\/skills.*写作技能/ }).tap()
      expect(await library.locator('.yy-ai-skill-row').count()).toBe(4)
      await library.getByRole('button', { name: '使用 会议纪要' }).tap()
      await writing.locator('.yy-ai-skill-chip').getByText('会议纪要').waitFor()
      expect(await phone.evaluate('window.__skillRequests.length')).toBe(0)
      await writing.getByRole('combobox', { name: '添加上下文' }).tap()
      await phone.getByRole('option', { name: '全文' }).tap()
      await writing.getByRole('button', { name: '发送', exact: true }).tap()
      await writing.getByText('已整理材料。', { exact: true }).waitFor()
      expect(await phone.evaluate('window.__skillRequests[0][0].text')).toContain('合并同一议题的讨论')
      expect(await writing.locator('.yy-ai-skill-chip').isVisible()).toBe(false)

      await writing.getByRole('button', { name: '写作技能' }).tap()
      await library.getByRole('button', { name: '导入 SKILL.md' }).tap()
      await library.getByText('核对发布稿的事实 和验收记录。').waitFor()
      const saved = await phone.evaluate('JSON.parse(localStorage.getItem("skill-session")).services.aiSkills[0]')
      expect(saved).toMatchObject({ name: 'release-review', instructions: '只能使用已经确认的发布编号。' })

      await phone.reload()
      await openAi()
      await input.fill('/skill release-review')
      await input.press('Enter')
      await writing.locator('.yy-ai-skill-chip').getByText('release-review').waitFor()
      await input.fill('核对这次发布')
      await writing.getByRole('button', { name: '发送', exact: true }).tap()
      await writing.getByText('已整理材料。', { exact: true }).waitFor()
      expect(await phone.evaluate('window.__skillRequests[0][0].text')).toContain('只能使用已经确认的发布编号。')
      expect(await phone.evaluate('window.__skillRequests[0].at(-1).text')).toContain('核对这次发布')
    } finally {
      await phone.close()
    }
  }, 16000)

  it('Android 智能体多轮读取授权文档，审阅后才写入，可取消和重试', async () => {
    const phone = await browser.newPage({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true })
    phone.setDefaultTimeout(5000)
    const source = '# 项目说明\r\n\r\n旧述第一段。\r\n\r\n待保留的内部文字。\r\n\r\n旧述第二段。\r\n'
    try {
      await phone.addInitScript(text => {
        const uri = 'content://qa/document/agent'
        const document = { uri, name: '智能体试稿.md', text, version: '1', bom: true, writable: true }
        const native = window as unknown as Record<string, any>
        const requests: any[] = []
        const writes: any[] = []
        const channels = new Map<number, (event: unknown) => void>()
        let callback = 0
        let stop: (() => void) | undefined
        let cancellations = 0
        native.__agentFixture = { requests, writes }
        const call = (id: string, name: string, args: object) => ({ id, name, arguments: JSON.stringify(args) })
        native.__TAURI_INTERNALS__ = {
          transformCallback(fn: (event: unknown) => void) { channels.set(++callback, fn); return callback },
          unregisterCallback(id: number) { channels.delete(id) },
          async invoke(cmd: string, payload: any) {
            if (cmd === 'android_pick') return uri
            if (cmd === 'android_read') return document
            if (cmd === 'android_write') { writes.push(payload); return { ...document, text: payload.text, version: '2' } }
            if (cmd === 'ai_settings') return {
              providers: [{ id: 'fixture', name: '测试服务', endpoint: 'https://agent.example.test/v1', protocol: 'chat', models: ['write'], hasKey: false }],
              active: { providerId: 'fixture', model: 'write' },
            }
            if (cmd === 'ai_cancel') { cancellations++; stop?.(); return null }
            if (cmd !== 'ai_agent_turn') return null
            const { request, event } = payload
            requests.push(structuredClone(request))
            const respond = (text: string, calls: ReturnType<typeof call>[] = []) => {
              const send = channels.get(event.id)
              if (text) send?.({ index: 0, message: { kind: 'delta', text } })
              send?.({ index: text ? 1 : 0, end: true })
              return { text, calls, output: [{ role: 'assistant', content: text, tool_calls: calls }] }
            }
            if (request.messages.at(-1).text.endsWith('测试取消')) {
              if (cancellations) return respond('重试完成')
              return new Promise(resolve => { stop = () => { channels.delete(event.id); resolve(null) } })
            }
            if (!request.history.length) return respond('', [
              call('find', 'search_documents', { query: '旧述' }),
              call('outline', 'document_outline', { document: 1 }),
              call('unavailable', 'read_document', { document: 99, start_line: 1, end_line: 1 }),
            ])
            if (request.history.length === 1) return respond('', [
              call('read1', 'read_document', { document: 1, start_line: 3, end_line: 3 }),
              call('read2', 'read_document', { document: 1, start_line: 7, end_line: 7 }),
            ])
            if (request.history.length === 2) return respond('', [
              call('edit1', 'propose_edit', { start_line: 3, end_line: 3, markdown: '第一处建议。\r\n' }),
              call('edit2', 'propose_edit', { start_line: 7, end_line: 7, markdown: '第二处建议。\n' }),
            ])
            return respond('已提出**两处修改**')
          },
        }
      }, source)
      await phone.goto(baseUrl + '/mobile.html')
      await phone.getByRole('button', { name: '打开文件', exact: true }).tap()
      await phone.getByRole('heading', { name: '智能体试稿.md' }).waitFor()
      const openAi = async () => {
        await phone.getByRole('button', { name: '更多操作' }).tap()
        await phone.getByRole('button', { name: 'AI 写作', exact: true }).tap()
      }
      await openAi()
      const writing = phone.getByRole('region', { name: 'AI 写作助手' })
      const agent = writing.getByRole('button', { name: '智能体', exact: true })
      const composer = writing.getByLabel('AI 指令输入')
      await agent.tap()
      await writing.getByRole('combobox', { name: '添加上下文' }).tap()
      await phone.getByRole('option', { name: '全文' }).tap()
      expect(await writing.getByLabel('上下文全文预览').textContent()).toBe(source)
      await composer.fill('整理两处项目描述')
      const send = writing.getByRole('button', { name: '发送', exact: true })
      const dimensions = (button: typeof send) => button.evaluate(element => {
        const control = element as HTMLButtonElement
        return [control.offsetWidth, control.offsetHeight]
      })
      expect(await dimensions(send)).toEqual([44, 44])
      await send.tap()
      await writing.getByText('两处修改', { exact: true }).waitFor()
      expect(await writing.locator('.yy-ai-messages .yy-markdown-content strong').textContent()).toBe('两处修改')
      expect(await writing.locator('.yy-ai-messages .yy-ai-trace-tool').count()).toBe(7)
      const diff = writing.getByRole('region', { name: '差异审阅建议' })
      expect(await diff.locator('[data-hunk]').count()).toBe(2)
      const requests = await phone.evaluate('window.__agentFixture.requests') as {
        id: string
        sessionId: string
        messages: { text: string }[]
        history: { results: { id: string; error: boolean; content: string }[] }[]
      }[]
      expect(requests).toHaveLength(4)
      expect(requests[0].sessionId).toMatch(/^[0-9a-f-]{36}$/)
      expect(requests.map(item => item.sessionId)).toEqual(Array(4).fill(requests[0].sessionId))
      expect(JSON.stringify(requests)).not.toContain('待保留的内部文字')
      expect(requests[0].messages.at(-1)!.text).not.toContain('旧述第一段')
      expect(JSON.parse(requests[1].history[0].results[0].content).matches.map((item: { line: number }) => item.line)).toEqual([3, 7])
      expect(requests[1].history[0].results[2]).toMatchObject({ id: 'unavailable', error: true })
      expect(JSON.parse(requests[2].history[1].results[0].content).markdown).toBe('旧述第一段。')
      expect(await phone.evaluate('window.__agentFixture.writes.length')).toBe(0)
      await diff.getByRole('button', { name: '全部应用' }).tap()
      await phone.getByRole('button', { name: '保存文档' }).tap()
      const after = source.replace('旧述第一段。', '第一处建议。').replace('旧述第二段。', '第二处建议。')
      await expect.poll(() => phone.evaluate('window.__agentFixture.writes[0]')).toMatchObject({ text: after, bom: true })

      await openAi()
      await phone.setViewportSize({ width: 280, height: 760 })
      await phone.addStyleTag({ content: '.yy-ai-composer-tools button { font-size: 18px !important }' })
      await composer.fill('测试取消')
      expect(await dimensions(send)).toEqual([44, 44])
      await send.tap()
      const stop = writing.getByRole('button', { name: '取消生成' })
      await stop.waitFor()
      expect(await dimensions(stop)).toEqual([44, 44])
      await stop.tap()
      await writing.getByText('智能体已取消', { exact: true }).waitFor()
      await writing.getByRole('button', { name: '重试上次请求' }).tap()
      await writing.getByText('重试完成', { exact: true }).waitFor()
      const last = await phone.evaluate('window.__agentFixture.requests.slice(-2)') as typeof requests
      expect(last[0].id).not.toBe(last[1].id)
      expect(last.map(item => item.sessionId)).toEqual(Array(2).fill(requests[0].sessionId))
      expect(last[0].messages).toEqual(last[1].messages)
      await writing.locator('.yy-ai-messages .yy-msg-assistant').last().getByRole('button', { name: '插入文档' }).tap()
      const insertReview = writing.getByRole('region', { name: '差异审阅建议' })
      await insertReview.getByText('插入 AI 回复', { exact: true }).waitFor()
      expect(await phone.evaluate('window.__agentFixture.writes.length')).toBe(1)
      await insertReview.getByRole('button', { name: '全部应用' }).tap()
      await phone.getByRole('button', { name: '保存文档' }).tap()
      await expect.poll(() => phone.evaluate('window.__agentFixture.writes[1]?.text')).toMatch(/(?:\r\n重试完成|重试完成\r\n)/)
      await openAi()
      await writing.getByRole('button', { name: '对话管理' }).tap()
      const conversations = phone.getByRole('region', { name: '对话管理' })
      await conversations.getByRole('button', { name: '新建对话' }).tap()
      await writing.waitFor()
      expect(await writing.locator('.yy-msg-user').count()).toBe(0)
    } finally {
      await phone.close()
    }
  }, 15000)

  it('Android 页面有进出动效，预测返回可跟手、取消与提交', async () => {
    const phone = await browser.newPage({ viewport: { width: 390, height: 736 }, isMobile: true, hasTouch: true })
    phone.setDefaultTimeout(5000)
    try {
      await phone.addInitScript(() => {
        const uri = 'content://qa/document/predictive-back'
        const native = window as unknown as Record<string, unknown>
        const backStates: { enabled: boolean; animated: boolean }[] = []
        native.__backStates = backStates
        native.__TAURI_INTERNALS__ = { invoke: async (cmd: string, args: { enabled: boolean; animated: boolean }) => {
          if (cmd === 'android_pick') return uri
          if (cmd === 'android_read') return { uri, name: '返回测试.md', text: '# 原始正文\n', bom: false, version: '1', writable: true }
          if (cmd === 'android_load_session') return { theme: 'default', animations: true, mode: 'source' }
          if (cmd === 'android_back_navigation') backStates.push({ enabled: args.enabled, animated: args.animated })
          if (cmd === 'ai_settings') return { providers: [], active: null }
          return null
        } }
      })
      await phone.goto(`${baseUrl}/mobile.html`)
      const nativeBack = () => phone.evaluate('window.__backStates.at(-1)')
      const gesture = (phase: 'start' | 'progress' | 'cancel', progress = 0, edge = 'left') => phone.evaluate(detail => {
        window.dispatchEvent(new CustomEvent('inkletter:android-back-gesture', { detail }))
      }, { phase, progress, edge })
      const back = () => phone.evaluate(() => window.dispatchEvent(new Event('inkletter:android-back', { cancelable: true })))
      const preview = phone.locator('[data-inkletter-back-preview]')
      const transform = () => preview.evaluate(element => {
        const matrix = new DOMMatrix(getComputedStyle(element).transform)
        return { x: matrix.m41, scale: matrix.m11 }
      })
      const more = phone.getByRole('button', { name: '更多操作' })
      const actions = phone.getByRole('region', { name: '文档操作' })
      const doc = phone.getByRole('heading', { name: '返回测试.md' })

      await expect.poll(nativeBack).toEqual({ enabled: false, animated: true })
      expect(await back()).toBe(true)
      await phone.getByRole('button', { name: '打开文件', exact: true }).click()
      await doc.waitFor()
      await expect.poll(nativeBack).toEqual({ enabled: true, animated: true })
      expect(await phone.evaluate(() => {
        document.querySelector<HTMLButtonElement>('.yy-mobile-editor [aria-label="更多操作"]')!.click()
        return document.querySelector('.yy-tool-page')!.getAnimations().length > 0
      })).toBe(true)
      await gesture('start')
      await gesture('progress', .25)
      const early = await transform()
      await gesture('progress', .75)
      const later = await transform()
      expect(early.x).toBeGreaterThan(0)
      expect(later.x).toBeGreaterThan(early.x)
      expect(later.scale).toBeLessThan(early.scale)
      expect(await phone.locator('.yy-mobile-document-area').evaluate(layer => layer.hasAttribute('inert') && !layer.classList.contains('yy-editor-covered'))).toBe(true)
      await gesture('cancel')
      await preview.waitFor({ state: 'detached' })
      await actions.waitFor()
      expect(await phone.locator('.yy-mobile-document-area').evaluate(layer => layer.classList.contains('yy-editor-covered'))).toBe(true)

      await actions.getByRole('button', { name: 'AI 写作' }).click()
      const writing = phone.getByRole('region', { name: 'AI 写作助手' })
      await writing.getByRole('button', { name: '模型配置' }).click()
      const models = phone.getByRole('region', { name: '模型配置' })
      await models.waitFor()
      await gesture('start', 0, 'right')
      await gesture('progress', .6, 'right')
      expect((await transform()).x).toBeLessThan(0)
      expect(await phone.locator('section[aria-label="AI 写作助手"]').evaluate(layer => layer.hasAttribute('inert'))).toBe(true)
      expect(await phone.evaluate(() => [0, 1].map(() => window.dispatchEvent(new Event('inkletter:android-back', { cancelable: true })))))
        .toEqual([false, false])
      await models.waitFor({ state: 'detached' })
      await writing.waitFor()
      await gesture('start', 0, 'right')
      await gesture('progress', .6, 'right')
      expect(await phone.locator('section[aria-label="文档操作"]').evaluate(layer => layer.hasAttribute('inert'))).toBe(true)
      expect(await back()).toBe(false)
      await actions.waitFor()
      await actions.getByRole('button', { name: '返回' }).click()
      await doc.waitFor()

      await gesture('start')
      await gesture('progress', .65)
      expect(await phone.locator('.yy-mobile-home').evaluate(layer => !layer.hasAttribute('hidden') && layer.hasAttribute('inert'))).toBe(true)
      expect(await back()).toBe(false)
      await phone.getByRole('main', { name: '文件入口' }).waitFor()
      await expect.poll(nativeBack).toEqual({ enabled: false, animated: true })

      await phone.getByRole('button', { name: '打开文件', exact: true }).click()
      await phone.locator('.cm-content .cm-line').first().click()
      await phone.keyboard.insertText('本地草稿')
      await gesture('start')
      expect(await preview.count()).toBe(0)
      expect(await back()).toBe(false)
      await phone.getByRole('region', { name: '未保存的编辑' }).waitFor()
      expect(await back()).toBe(false)
      expect(await phone.locator('.cm-content').innerText()).toContain('本地草稿')

      await more.click()
      const animationSetting = actions.getByRole('button', { name: '界面动画' })
      await animationSetting.click()
      await expect.poll(nativeBack).toEqual({ enabled: true, animated: false })
      await gesture('start')
      expect(await preview.count()).toBe(0)
      await back()
      await doc.waitFor()
      await more.click()
      await animationSetting.click()
      await expect.poll(nativeBack).toEqual({ enabled: true, animated: true })
      await gesture('start')
      await gesture('progress', .4)
      expect(await preview.count()).toBe(1)
      await phone.emulateMedia({ reducedMotion: 'reduce' })
      await expect.poll(nativeBack).toEqual({ enabled: true, animated: false })
      expect(await preview.count()).toBe(0)
      await gesture('start')
      expect(await preview.count()).toBe(0)
      await back()
      await doc.waitFor()
    } finally {
      await phone.close()
    }
  }, 15000)

  it('Android 从大纲返回及触屏编辑表格时持续渲染，保存与源码切换保留原文', async () => {
    const phone = await browser.newPage({ viewport: { width: 390, height: 736 }, isMobile: true, hasTouch: true })
    phone.setDefaultTimeout(5000)
    const markdown = '# 手机写作\r\n\r\n## 表格示例\n\n| 项目 | 状态 |\r| :--- | ---: |\r\n| **原值** | 就绪 |\n'
    try {
      await phone.addInitScript(text => {
        const uri = 'content://qa/document/table-edit'
        const document = { uri, name: '单元格.md', text, version: '1', bom: true, writable: true }
        const native = window as unknown as Record<string, unknown>
        native.__tableWrites = []
        native.__TAURI_INTERNALS__ = { invoke: async (cmd: string, args: { text: string }) => {
          if (cmd === 'android_pick') return uri
          if (cmd === 'android_read') return document
          if (cmd === 'android_write') { native.__tableWrites = [args]; return { ...document, text: args.text, version: '2' } }
          return null
        } }
      }, markdown)
      await phone.goto(`${baseUrl}/mobile.html`)
      await phone.getByRole('button', { name: '打开文件', exact: true }).tap()
      await phone.getByRole('button', { name: '大纲', exact: true }).tap()
      await phone.getByRole('region', { name: '文档大纲' }).getByRole('button', { name: '表格示例' }).tap()
      const table = phone.getByRole('table')
      await table.getByRole('cell', { name: '就绪' }).tap()
      const cellEditor = table.locator('.live-cell-editor .cm-content')
      await cellEditor.waitFor()
      await cellEditor.press('End')
      await phone.keyboard.insertText('｜已核对|下一项')
      await cellEditor.waitFor()
      expect(await table.locator('strong').innerText()).toBe('原值')
      expect(await table.innerText()).toContain('已核对')
      const expected = markdown.replace('就绪', '就绪｜已核对\\|下一项')
      await phone.getByRole('button', { name: '保存文档' }).tap()
      await expect.poll(() => phone.evaluate('window.__tableWrites[0]')).toMatchObject({ text: expected, bom: true })
      await phone.getByRole('button', { name: '源码', exact: true }).tap()
      expect(await phone.locator('#write').innerText()).toContain('| **原值** | 就绪｜已核对\\|下一项 |')
      await phone.getByRole('button', { name: '实时', exact: true }).tap()
      await table.waitFor()
      await phone.getByRole('button', { name: '撤销', exact: true }).tap()
      const originalCell = table.getByRole('cell', { name: '就绪', exact: true })
      await originalCell.waitFor()

      const operations = phone.getByRole('region', { name: '表格操作', exact: true })
      const touch = { pointerType: 'touch', isPrimary: true, pointerId: 1, clientX: 100, clientY: 180 }
      const pointer = (cell: Locator, type: string, clientY = touch.clientY) => cell.evaluate(
        (element, { type, touch }) => element.dispatchEvent(new PointerEvent(type, { ...touch, bubbles: true })),
        { type, touch: { ...touch, clientY } })
      await pointer(originalCell, 'pointerdown')
      await pointer(originalCell, 'pointermove', 210)
      await operations.waitFor({ state: 'visible', timeout: 550 }).then(
        () => { throw new Error('滑动单元格时打开了长按菜单') },
        error => { if (error.name !== 'TimeoutError') throw error })
      await pointer(originalCell, 'pointerup')

      async function longPress(cell: Locator) {
        await pointer(cell, 'pointerdown')
        await operations.waitFor()
        await phone.evaluate(touch => document.dispatchEvent(new PointerEvent('pointerup', touch)), touch)
      }
      await longPress(originalCell)
      expect(await operations.getByRole('button', { name: '选中整张表格' }).isVisible()).toBe(true)
      expect(await operations.getByRole('button', { name: '删除表格' }).isVisible()).toBe(true)
      expect(await operations.getByRole('button', { name: '上移该行' }).isDisabled()).toBe(true)
      await operations.getByRole('button', { name: '右侧插入列' }).tap()
      await table.getByRole('row').last().getByRole('cell').nth(2).waitFor()
      await phone.getByRole('button', { name: '保存文档' }).tap()
      const expanded = markdown.replace('| 项目 | 状态 |', '| 项目 | 状态 |  |')
        .replace('| :--- | ---: |', '| :--- | ---: | --- |').replace('| **原值** | 就绪 |', '| **原值** | 就绪 |  |')
      await expect.poll(() => phone.evaluate('window.__tableWrites[0]')).toMatchObject({ text: expanded, bom: true })
      await phone.getByRole('button', { name: '撤销', exact: true }).tap()
      await expect.poll(() => table.getByRole('row').last().getByRole('cell').count()).toBe(2)
      await longPress(originalCell)
      await operations.getByRole('button', { name: '选中整张表格' }).tap()
      // CodeMirror 选区覆盖的是整块表格组件，用编辑器复制载荷核对实际 Markdown 范围。
      const selection = await phone.locator('#write .cm-content').first().evaluate(element => {
        const clipboardData = new DataTransfer()
        element.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }))
        return clipboardData.getData('text/plain')
      })
      expect(selection).toBe(markdown.slice(markdown.indexOf('| 项目'), -1))
    } finally {
      await phone.close()
    }
  }, 15000)

  it('Android 实时编辑滚离长表格再返回时保留区块高度', async () => {
    const phone = await browser.newPage({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true })
    const rows = Array.from({ length: 30 }, (_, index) => `| 项目 ${index + 1} | ${'这是可以换行的单元格说明。'.repeat(4)} |`)
    const tail = Array.from({ length: 120 }, (_, index) => `后续正文 ${index + 1}`).join('\n\n')
    const markdown = ['# 长表格笔记', '', '| 项目 | 说明 |', '| --- | --- |', ...rows, '', tail].join('\n')
    try {
      await phone.addInitScript(text => {
        const uri = 'content://qa/document/table-scroll'
        const native = window as unknown as Record<string, unknown>
        native.__TAURI_INTERNALS__ = { invoke: async (command: string) => {
          if (command === 'android_pick') return uri
          if (command === 'android_read') return { uri, text, name: '长表格.md', version: '1', bom: false, writable: true }
          return null
        } }
      }, markdown)
      await phone.goto(`${baseUrl}/mobile.html`)
      await phone.getByRole('button', { name: '打开文件', exact: true }).tap()
      const table = phone.getByRole('table')
      await table.waitFor()
      const height = await phone.evaluate(`(async () => {
        const { EditorView } = await import('/node_modules/@codemirror/view/dist/index.js')
        const view = EditorView.findFromDOM(document.querySelector('#write > .cm-editor'))
        const paper = document.querySelector('.yy-paper')
        const pos = view.posAtDOM(paper.querySelector('.live-table-preview'))
        window.__tableScroll = { view, paper, pos }
        await new Promise(requestAnimationFrame)
        return view.lineBlockAt(pos).height
      })()`) as number
      expect(height).toBeGreaterThan(1000)

      await phone.locator('.yy-paper').evaluate(paper => { paper.scrollTop = paper.scrollHeight })
      await table.waitFor({ state: 'detached' })
      const away = await phone.evaluate('window.__tableScroll.view.lineBlockAt(window.__tableScroll.pos).height') as number
      expect(Math.abs(away - height)).toBeLessThan(2)

      const heights = await phone.evaluate(`(async () => {
        const { view, paper, pos } = window.__tableScroll
        const block = view.lineBlockAt(pos)
        paper.scrollTop = block.bottom - paper.clientHeight / 2
        const heights = []
        for (let frame = 0; frame < 10; frame++) {
          await new Promise(requestAnimationFrame)
          heights.push(view.lineBlockAt(pos).height)
        }
        return heights
      })()`) as number[]
      await table.waitFor()
      expect(Math.max(...heights.map(value => Math.abs(value - height)))).toBeLessThan(2)
    } finally {
      await phone.close()
    }
  }, 15000)

  it('Android 在窄屏、横屏和大字号下保持工具可点，宽表格只在块内横向滚动', async () => {
    const title = '记录与分析_' + 'LONG_DOCUMENT_FILENAME_'.repeat(9) + '.md'
    const columns = Array.from({ length: 24 }, (_, i) => '独立配置说明第' + (i + 1) + '列')
    const text = '# ' + 'LONG_SECTION_HEADING_'.repeat(5) + '\n\n短正文可以自然换行。\n\n| ' + columns.join(' | ') +
      ' |\n| ' + columns.map(() => '---').join(' | ') + ' |\n| ' + columns.map(() => '宽表格内容').join(' | ') + ' |\n'
    const cases = [
      { width: 280, height: 740, density: 2, left: 0, right: 0, enlarged: false },
      { width: 320, height: 740, density: 3, left: 12, right: 14, enlarged: true },
      { width: 393, height: 820, density: 2.75, left: 0, right: 0, enlarged: false },
      { width: 820, height: 385, density: 3.5, left: 32, right: 25, enlarged: true },
    ]
    for (const { width, height, density, left, right, enlarged } of cases) {
      const phone = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: density, isMobile: true, hasTouch: true })
      phone.setDefaultTimeout(5000)
      try {
        await phone.emulateMedia({ reducedMotion: 'reduce' })
        await phone.addInitScript(({ title, text, left, right }) => {
          const uri = 'content://qa/long-document'
          const native = window as unknown as Record<string, unknown>
          native.__TAURI_INTERNALS__ = { invoke: async (cmd: string) => {
            if (cmd === 'android_pick') return uri
            if (cmd === 'android_read') return { uri, name: title, text, bom: false, version: '1', writable: true }
            if (cmd === 'android_insets') return { top: 24, bottom: 10, left, right }
          if (cmd === 'plugin_list') return []
          if (cmd === 'plugin_market_list') return { name: '内置插件', source: null, plugins: [] }
            return null
          } }
        }, { title, text, left, right })
        await phone.goto(`${baseUrl}/mobile.html`)
        const home = phone.getByRole('main', { name: '文件入口' })
        await home.getByRole('region', { name: '最近打开' }).getByText('暂无最近打开的文档').waitFor()
        const launch = await home.locator('.yy-mobile-launch-actions > button:not([hidden])').evaluateAll(buttons =>
          buttons.map(button => {
            const { left, width, top, bottom } = button.getBoundingClientRect()
            return { left, width, top, bottom }
          }))
        expect(launch).toHaveLength(3)
        for (const [index, button] of launch.entries()) {
          expect(button.left).toBe(launch[0].left)
          expect(button.width).toBe(launch[0].width)
          if (index > 0) expect(button.top).toBeGreaterThanOrEqual(launch[index - 1].bottom)
        }
        await phone.getByRole('button', { name: '打开文件', exact: true }).click()
        await phone.getByRole('heading', { name: title, exact: true }).waitFor()
        if (enlarged) await phone.addStyleTag({ content: 'html { -webkit-text-size-adjust: 150%; } .yy-mobile-mode { font-size: 21px; } .document-theme { font-size: 24px; }' })
        const geometry = await phone.evaluate(() => {
          const bounds = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().toJSON()
          const title = document.querySelector<HTMLElement>('.yy-mobile-editor .yy-mobile-title')!
          return { viewport: document.documentElement.clientWidth, header: bounds('.yy-mobile-editor .yy-mobile-header'),
            footer: bounds('.yy-mobile-footer'), ellipsis: title.clientWidth < title.scrollWidth && getComputedStyle(title).textOverflow === 'ellipsis' }
        })
        expect(geometry.viewport).toBe(width)
        expect(geometry.header.right, JSON.stringify(geometry)).toBeLessThanOrEqual(width)
        expect(geometry.footer.right, JSON.stringify(geometry)).toBeLessThanOrEqual(width)
        expect(geometry.ellipsis).toBe(true)
        for (const label of ['打开文件', '保存文档', '文档主题', '更多操作', '实时', '源码', '大纲', '查找替换', '撤销', '重做']) {
          const button = (await phone.getByRole('button', { name: label, exact: true }).boundingBox())!
          expect(button.x, label).toBeGreaterThanOrEqual(left)
          expect(button.x + button.width, label).toBeLessThanOrEqual(width - right)
          expect(button.width, label).toBeGreaterThanOrEqual(44)
          expect(button.height, label).toBeGreaterThanOrEqual(44)
        }
        // 大字号的长标题可能把表格推出视窗，先像用户一样滚到表格所在的文末。
        await phone.locator('.yy-paper').evaluate(paper => { paper.scrollTop = paper.scrollHeight })
        const table = phone.locator('.live-block-preview').filter({ has: phone.locator('table') })
        await table.waitFor()
        expect(await table.evaluate(element => {
          element.scrollLeft = 100
          const paper = element.closest('.yy-paper')!
          return element.scrollLeft > 0 && paper.scrollWidth <= paper.clientWidth + 1
        })).toBe(true)
        await phone.getByRole('button', { name: '查找替换', exact: true }).click()
        const close = phone.getByRole('button', { name: '关闭查找替换', exact: true })
        const box = (await close.boundingBox())!
        expect(box.x + box.width).toBeLessThanOrEqual(width - right)
        await close.click()

        await phone.getByRole('button', { name: '更多操作' }).click()
        const menu = phone.getByRole('region', { name: '文档操作' })
        const baseline = await menu.evaluate(page => {
          const title = page.querySelector('header')!.getBoundingClientRect()
          const list = page.querySelector<HTMLElement>('.yy-mobile-file-list')!
          const body = list.getBoundingClientRect()
          list.scrollTop = list.scrollHeight
          return { title: title.toJSON(), body: body.toJSON(), scroll: list.scrollTop, outerScroll: page.scrollTop,
            stable: title.top === page.querySelector('header')!.getBoundingClientRect().top }
        })
        expect(baseline.title.top).toBeGreaterThanOrEqual(24)
        expect(baseline.title.left).toBeGreaterThanOrEqual(left)
        expect(baseline.body.top).toBeGreaterThanOrEqual(baseline.title.bottom)
        expect(baseline.body.bottom).toBeLessThanOrEqual(height - 10)
        expect(baseline.body.right).toBeLessThanOrEqual(width - right)
        expect(baseline.outerScroll).toBe(0)
        expect(baseline.stable).toBe(true)
        if (width > height) expect(baseline.scroll).toBeGreaterThan(0)

        await menu.getByRole('button', { name: '插件市场', exact: true }).click()
        const plugins = phone.getByRole('region', { name: '插件管理' })
        await plugins.getByRole('button', { name: '内置插件', exact: true }).click()
        expect(await phone.locator('dialog[open]').count()).toBe(0)
        const pageTitle = (await plugins.getByRole('heading', { name: '插件管理' }).boundingBox())!
        expect(pageTitle.y).toBeGreaterThanOrEqual(24)
        const search = (await plugins.getByRole('searchbox', { name: '搜索插件' }).boundingBox())!
        expect(search.x).toBeGreaterThanOrEqual(left)
        expect(search.x + search.width).toBeLessThanOrEqual(width - right)
        await plugins.getByRole('button', { name: '返回' }).click()
        await menu.waitFor()
        expect(await menu.locator('.yy-mobile-file-list').evaluate(list => list.scrollTop)).toBe(baseline.scroll)
        await menu.getByRole('button', { name: '返回' }).click()
        expect(await phone.getByRole('heading', { name: title, exact: true }).isVisible()).toBe(true)
      } finally {
        await phone.close()
      }
    }
  }, 30000)

  it('Android 在首页恢复最近记录，可重新打开或移出失效项，保留未保存的编辑', async () => {
    const phone = await browser.newPage({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true })
    phone.setDefaultTimeout(5000)
    try {
      await phone.addInitScript(() => {
        const first = 'content://qa/document/first'
        const second = 'content://qa/document/second'
        const workspace = 'content://qa/tree/notes'
        const choices = [first, second]
        const native = window as unknown as Record<string, unknown>
        native.__TAURI_INTERNALS__ = { invoke: async (cmd: string, args: { uri?: string; session?: unknown }) => {
          if (cmd === 'android_pick') {
            localStorage.setItem('picks', String(Number(localStorage.getItem('picks')) + 1))
            return choices.shift() ?? null
          }
          if (cmd === 'android_read') {
            if (args.uri === localStorage.getItem('revoked')) throw new Error('已撤销文件访问权限')
            const name = args.uri === first ? '第一份.md' : '第二份.md'
            return { uri: args.uri, name, text: `${name} 的正文\n`, version: '1', writable: true, bom: false }
          }
          if (cmd === 'android_load_session') return JSON.parse(localStorage.getItem('session') ?? 'null')
          if (cmd === 'android_save_session') localStorage.setItem('session', JSON.stringify(args.session))
          if (cmd === 'android_pick_workspace') return workspace
          if (cmd === 'android_workspace') return { entries: [{ uri: first, name: '第一份.md', path: '笔记/第一份.md' }] }
          return null
        } }
      })
      await phone.goto(`${baseUrl}/mobile.html`)
      expect(await phone.evaluate(() => localStorage.getItem('picks'))).toBeNull()
      await phone.getByRole('button', { name: '打开文件', exact: true }).click()
      await phone.getByRole('heading', { name: '第一份.md' }).waitFor()
      await phone.getByRole('button', { name: '打开文件', exact: true }).click()
      await phone.getByRole('heading', { name: '第二份.md' }).waitFor()
      expect(await phone.getByRole('main', { name: '文件入口' }).isVisible()).toBe(false)
      await expect.poll(() => phone.evaluate(() => JSON.parse(localStorage.getItem('session') ?? '{}').recent?.length)).toBe(2)

      await phone.reload()
      const landing = phone.getByRole('main', { name: '文件入口' })
      const latest = landing.getByRole('region', { name: '最近打开' })
      await latest.waitFor()
      expect(await latest.getByRole('button').allTextContents()).toEqual(['第二份.md', '第一份.md'])
      expect(await phone.evaluate(() => localStorage.getItem('picks'))).toBe('2')
      const menu = phone.getByRole('region', { name: '文档操作' })
      const recent = phone.locator('.yy-tool-page[aria-label="最近打开"]')
      await phone.getByRole('button', { name: '更多操作' }).click()
      await menu.getByRole('button', { name: '最近打开' }).click()
      await recent.getByRole('button', { name: '返回' }).click()
      await menu.getByRole('button', { name: '返回' }).click()
      await latest.getByRole('button', { name: '第二份.md' }).click()
      await phone.getByRole('heading', { name: '第二份.md' }).waitFor()
      await phone.getByRole('button', { name: '更多操作' }).click()
      await menu.getByRole('button', { name: '工作区', exact: true }).click()
      const workspace = phone.getByRole('region', { name: '工作区', exact: true })
      await workspace.getByRole('searchbox', { name: '筛选或检索工作区' }).fill('第一份')
      await workspace.getByRole('button', { name: '笔记/第一份.md' }).click()
      await phone.getByRole('heading', { name: '第一份.md' }).waitFor()
      await phone.locator('.cm-content .cm-line').first().click()
      await phone.keyboard.insertText('本地草稿')

      await phone.getByRole('button', { name: '更多操作' }).click()
      await menu.getByRole('button', { name: '最近打开' }).click()
      expect(await recent.locator('.yy-mobile-recent-list button').allTextContents()).toEqual(['第一份.md', '第二份.md'])
      await recent.getByRole('button', { name: '第二份.md' }).click()
      await phone.getByRole('heading', { name: '第二份.md' }).waitFor()
      const tabs = phone.getByRole('group', { name: '打开的文档' })
      await tabs.getByRole('button', { name: '第一份.md •', exact: true }).click()
      expect(await phone.locator('.cm-content').innerText()).toContain('本地草稿')
      await phone.getByRole('button', { name: '撤销', exact: true }).click()
      expect(await phone.locator('.cm-content').innerText()).not.toContain('本地草稿')
      await phone.getByRole('button', { name: '重做', exact: true }).click()
      await tabs.getByRole('button', { name: '关闭 第二份.md' }).click()
      await phone.getByRole('heading', { name: '第一份.md' }).waitFor()
      await phone.evaluate(() => localStorage.setItem('revoked', 'content://qa/document/second'))
      await phone.getByRole('button', { name: '更多操作' }).click()
      await menu.getByRole('button', { name: '最近打开' }).click()
      await recent.getByRole('button', { name: '第二份.md' }).click()
      await phone.getByRole('region', { name: '无法打开最近文件' }).getByRole('button', { name: '移出记录' }).click()
      await recent.getByRole('button', { name: '第二份.md' }).waitFor({ state: 'detached' })
      await recent.getByRole('button', { name: '返回' }).click()
      await menu.getByRole('button', { name: '返回' }).click()
      await phone.getByRole('heading', { name: '第一份.md' }).waitFor()
      expect(await phone.locator('.cm-content').innerText()).toContain('本地草稿')
      await expect.poll(() => phone.evaluate(() => JSON.parse(localStorage.getItem('session') ?? '{}').recent?.map((item: { name: string }) => item.name)))
        .toEqual(['第一份.md'])
    } finally {
      await phone.close()
    }
  }, 15000)

  it('桌面跨文档标题跳转保留草稿和撤销，另存时保留原引用，历史恢复前保留当前稿', async () => {
    await page.goto(`${baseUrl}/__ui_harness__`)
    await page.evaluate(String.raw`(async () => {
      const { mockIPC, mockWindows } = await import('/node_modules/@tauri-apps/api/mocks.js')
      mockWindows('main')
      const source = '/fixture/source/原稿.md'
      const target = '/fixture/source/目标.md'
      const output = '/fixture/copy/副本.md'
      const sourceText = '# 原稿\r\n\r\n[跳转](目标.md#目标标题)\r\n\r\n![图](图.png)\r\n\r\n原文'
      const targetText = '# 目标\n\n## 目标标题\n\n目标原文'
      const docs = { [source]: sourceText, [target]: targetText }
      const audit = window.__tabsAudit = { checkpoints: [], saves: [], history: [] }
      let requested = false
      const snapshot = (path, version) => ({ path, text: docs[path], name: path.split('/').at(-1), version, bom: false })
      mockIPC((cmd, args) => {
        if (cmd === 'settings_load') return { autosave: false }
        if (['theme_list', 'plugin_list', 'settings_recent'].includes(cmd)) return []
        if (cmd === 'document_window_request' && !requested) { requested = true; return { path: source } }
        if (cmd === 'open_document') return snapshot(args.path, '1')
        if (cmd === 'document_version') return args.path === output ? null : '1'
        if (cmd === 'save_recovery') audit.checkpoints.push(args.recovery)
        if (cmd === 'plugin:path|dirname') return args.path.slice(0, args.path.lastIndexOf('/'))
        if (cmd === 'plugin:path|join' || cmd === 'plugin:path|resolve') return args.paths.join('/')
        if (cmd === 'plugin:dialog|save') return output
        if (cmd === 'save_document') { docs[args.path] = args.text; audit.saves.push(args); return snapshot(args.path, '2') }
        if (cmd === 'document_history_list') return [{ id: 'old', time: 1, bytes: 9, version: 'old' }]
        if (cmd === 'document_history_read') return '# 旧稿\r\n\r\n可以恢复'
        if (cmd === 'document_history_keep') audit.history.push(args)
        return null
      }, { shouldMockEvents: true })
      await import('/src/main.ts')
    })()`)
    const title = page.locator('.yy-doc-title-text')
    const content = page.locator('.cm-content')
    const tabs = page.getByRole('group', { name: '打开的文档' })
    const file = page.locator('[data-menu="file"]')
    await title.getByText('原稿.md', { exact: true }).waitFor()
    await content.locator('.cm-line').last().click()
    await page.keyboard.press('End')
    await page.keyboard.insertText('尚未保存')
    await page.locator('[data-markdown-url]').dispatchEvent('click', { ctrlKey: true })
    await title.getByText('目标.md', { exact: true }).waitFor()
    await expect.poll(() => page.evaluate('window.__tabsAudit.checkpoints.at(-1)?.text')).toContain('尚未保存')
    await tabs.getByRole('button', { name: '原稿.md •', exact: true }).click()
    expect(await content.innerText()).toContain('尚未保存')
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
    await page.keyboard.press(`${modifier}+z`)
    expect(await content.innerText()).not.toContain('尚未保存')
    await page.keyboard.insertText('当前稿')
    await file.click()
    await page.getByRole('menuitem', { name: '另存为…' }).click()
    await page.getByRole('dialog', { name: '保留本地引用' }).getByRole('button', { name: '继续使用原引用' }).click()
    await title.getByText('副本.md', { exact: true }).waitFor()
    const written = await page.evaluate('window.__tabsAudit.saves.at(-1).text')
    expect(written).toContain('../source/%E5%9B%BE.png')
    expect(written).toContain('../source/%E7%9B%AE%E6%A0%87.md#目标标题')
    await file.click()
    await page.getByRole('menuitem', { name: '文档历史…' }).click()
    await page.getByRole('dialog', { name: '文档历史' }).locator('.app-history-list button').click()
    await page.getByRole('dialog', { name: '对比并恢复版本' }).getByRole('button', { name: '恢复到编辑器' }).click()
    await expect.poll(() => content.innerText()).toContain('可以恢复')
    expect(await page.evaluate('window.__tabsAudit.history.at(-1).text')).toBe(written)
  }, 20000)

  it('导入主题的标题底线占满实时编辑行，内边距不会盖住随后正文', async () => {
    await mountTestHarness()
    const markdown = '## 使用\r\n\r\n1. 在文件菜单打开文档。\r\n\r\n## Android\n\n预览版提供 APK。\n'
    const boxes = await page.evaluate(async markdown => {
      const { editor, shell } = (window as unknown as Record<string, any>).__test
      shell.setThemes([{ id: 'vue-like', name: '标题边框样本', styles: [`
        .document-theme h2 { font-size: 1.75rem; margin: 35px 0 15px; line-height: 1.225;
          padding-bottom: .5em; border-bottom: 1px solid #ddd; }
      `] }], 'vue-like')
      editor.setMarkdown(markdown)
      editor.select({ anchor: markdown.indexOf('预览版'), head: markdown.indexOf('预览版') })
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      return [...document.querySelectorAll('.live-h2 > h2')].map(heading => {
        const bounds = heading.getBoundingClientRect()
        const row = heading.parentElement!
        const line = row.getBoundingClientRect()
        return { width: bounds.width, lineWidth: line.width, border: getComputedStyle(heading).borderBottomWidth,
          rowBottom: line.bottom, headingBottom: bounds.bottom, nextTop: row.nextElementSibling!.getBoundingClientRect().top }
      })
    }, markdown)
    expect(boxes).toHaveLength(2)
    for (const box of boxes) {
      expect(box.border).toBe('1px')
      expect(box.width).toBeCloseTo(box.lineWidth)
      expect(box.headingBottom).toBeLessThan(box.rowBottom)
      expect(box.nextTop).toBeGreaterThanOrEqual(box.rowBottom)
    }
    expect(await page.evaluate(() => {
      const { editor } = (window as unknown as Record<string, any>).__test
      editor.setMode('source')
      return editor.getMarkdown()
    })).toBe(markdown)
  })

  it('Android 触屏展开图片、链接、公式和图表源码，并能在短视口内编辑保存', async () => {
    const phone = await browser.newPage({ viewport: { width: 390, height: 736 }, isMobile: true, hasTouch: true })
    const markdown = '# 交付\r\n\r\n![布局](插图/布局.png)\r\n\r\n[资料](https://example.test)\r\n\r\n计算 $a+b$。\r\n\r\n```mermaid\r\nflowchart LR\r\n  A[备料] --> B[安装]\r\n```\r\n'
    try {
      await phone.addInitScript(text => {
        const uri = 'content://qa/tree/folder/document/notes'
        const image = 'content://qa/tree/folder/document/image'
        const root = 'content://qa/tree/folder'
        const document = { uri, name: '手册.md', text, version: '1', bom: false, writable: true }
        const native = window as any
        native.__visited = []
        native.__TAURI_INTERNALS__ = { invoke: async (cmd: string, args: { url: string; text: string }) => {
          if (cmd === 'android_pick_workspace') return root
          if (cmd === 'android_workspace') return { entries: [
            { uri, name: '手册.md', path: '手册.md' }, { uri: image, name: '布局.png', path: '插图/布局.png', kind: 'image' },
          ] }
          if (cmd === 'android_read') return document
          if (cmd === 'android_image') return '/assets/app-icon.png'
          if (cmd === 'visit_link') native.__visited.push(args.url)
          if (cmd === 'android_write') { native.__written = args.text; return { ...document, text: args.text, version: '2' } }
          return null
        } }
      }, markdown)
      await phone.goto(`${baseUrl}/mobile.html`)
      await phone.getByRole('button', { name: '打开工作区' }).tap()
      const workspace = phone.getByRole('region', { name: '工作区', exact: true })
      await workspace.getByRole('button', { name: '插图/布局.png' }).tap()
      const preview = phone.getByRole('region', { name: '图片预览' })
      await preview.getByRole('img', { name: '布局.png' }).waitFor()
      await preview.getByRole('button', { name: '返回' }).tap()
      await workspace.getByRole('button', { name: '手册.md' }).tap()
      const image = phone.locator('#write img[alt="布局"]')
      await image.waitFor()
      expect(await phone.locator('#write .live-media-source').count()).toBe(0)
      await image.tap()
      expect(await phone.locator('#write .live-media-source').innerText()).toBe('![布局](插图/布局.png)')
      await phone.getByRole('link', { name: '资料' }).tap()
      expect(await phone.locator('#write .live-media-source').innerText()).toBe('[资料](https://example.test)')
      const open = phone.getByRole('link', { name: '打开链接' })
      await open.waitFor()
      const touchArea = (await open.boundingBox())!
      expect(touchArea.width).toBeGreaterThanOrEqual(44)
      expect(touchArea.height).toBeGreaterThanOrEqual(44)
      await open.tap()
      expect(await phone.evaluate('window.__visited')).toEqual(['https://example.test'])
      await phone.locator('#write math').tap()
      expect(await phone.locator('#write .live-media-source').innerText()).toBe('$a+b$')

      const graph = phone.getByRole('button', { name: '编辑图表' })
      await graph.locator('svg').waitFor()
      await graph.tap()
      await phone.setViewportSize({ width: 390, height: 350 })
      const editor = phone.getByRole('textbox', { name: 'Markdown 文档' })
      await editor.getByText('```mermaid', { exact: true }).waitFor()
      expect(await editor.locator('.live-media-source').count()).toBe(0)
      await phone.keyboard.press('End')
      await phone.keyboard.insertText('\n  A --> C[验收]')
      await graph.getByText('验收', { exact: true }).waitFor()
      expect(await phone.locator('.yy-paper').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
      await phone.getByRole('button', { name: '保存文档' }).tap()
      expect(await phone.evaluate('window.__written')).toContain('C[验收]')
      expect(await phone.evaluate('window.__written')).toContain('![布局](插图/布局.png)\r\n')
    } finally {
      await phone.close()
    }
  }, 20_000)

  it('主题区块在实时编辑与导出中使用相同的标签和留白，点击区块可修改原文', async () => {
    await page.setViewportSize({ width: 1360, height: 1800 })
    const output = await browser.newPage({ viewport: page.viewportSize()! })
    try {
      await mountTestHarness()
      await page.evaluate(`(async () => {
        const { exportHtml } = await import('/src/export.ts')
        window.__test.exportHtml = exportHtml
      })()`)
      const markdown = [
        '---', 'title: 区块样本', '---', '', '## **行内样式**', '',
        '[TOC]', '', '> 第一行引用', '> 第二行引用', '', '  ***  ', '',
        '| 字段 | 内容 |', '| --- | --- |', '| 时长 | 一天 |', '',
        '```js', 'const ready = true', '```', '', '最后一行。',
      ].join('\r\n')
      const sample: Theme = { id: 'block-layout', name: '区块布局样本', styles: [`
        .document-theme hr { height: 3px; margin: 12px 0 16px; background: #ddd; border: 0; }
        .document-theme blockquote { margin: 9px 0 14px; border-left: 4px solid #999; padding: 9px 18px; }
        .document-theme pre.md-meta-block { padding-top: 17px; }
        .document-theme .md-toc-content { padding-bottom: 21px; }
        .document-theme table { margin-bottom: 23px; }
        .document-theme pre.md-fences { margin-bottom: 25px; }
      `] }
      const extract = (platform: Page) => platform.evaluate(() => {
        const element = (selector: string) => document.querySelector<HTMLElement>('#write ' + selector)!
        const style = (selector: string) => getComputedStyle(element(selector))
        return {
          rule: [style('hr').height, style('hr').marginTop, style('hr').marginBottom],
          quote: [style('blockquote').borderLeftWidth, style('blockquote').paddingTop, style('blockquote').paddingLeft],
          metadata: style('pre.md-meta-block').paddingTop,
          toc: [style('nav .md-toc-content').display, style('nav .md-toc-content').paddingBottom],
          table: style('table').marginBottom,
          fence: style('pre.md-fences').marginBottom,
        }
      })
      const builtins = await page.evaluate(() => (window as unknown as Record<string, any>).__test.builtinThemes as Theme[])
      const imported = importedThemes()
      for (const theme of [sample, ...builtins, ...imported]) {
        const html = await page.evaluate(async ({ markdown, theme }) => {
          const { editor, shell, exportHtml } = (window as unknown as Record<string, any>).__test
          shell.setThemes([theme], theme.id)
          editor.setMarkdown(markdown)
          editor.select({ anchor: markdown.length, head: markdown.length })
          return await exportHtml(markdown, '区块样本', {}, theme, false, shell.getAppearance())
        }, { markdown, theme })
        await output.setContent(html)
        await page.locator('#write .live-toc .md-toc-inner').first().waitFor()
        await page.locator('#write .live-block-preview pre.md-fences').waitFor()
        expect(await page.locator('#write hr').count(), theme.name).toBe(1)
        expect(await page.locator('#write blockquote').textContent(), theme.name).toContain('第二行引用')
        const live = await extract(page)
        const exported = await extract(output)
        expect(live.rule[0], theme.name).toBe(exported.rule[0])
        expect(live.quote[0], theme.name).toBe(exported.quote[0])
        expect(live.toc[0], theme.name).toBe('block')
        if (theme === sample) {
          expect(live).toEqual({ rule: ['3px', '12px', '16px'], quote: ['4px', '9px', '18px'],
            metadata: '17px', toc: ['block', '21px'], table: '23px', fence: '25px' })
          expect(live).toEqual(exported)
        }
        if (theme.name === 'whitey') {
          expect(await page.locator('#write h2').evaluate(heading => getComputedStyle(heading, '::after').width)).toBe('100px')
        }
      }
      await page.locator('#write .live-block-preview blockquote').click()
      await page.locator('#write .cm-line.live-quote').first().waitFor()
      await page.keyboard.press('End')
      await page.keyboard.insertText('（已修改）')
      const roundTrip = await page.evaluate(() => {
        const { editor } = (window as unknown as Record<string, any>).__test
        editor.setMode('source')
        return editor.getMarkdown()
      })
      expect(roundTrip).toBe(markdown.replace('第一行引用', '第一行引用（已修改）'))
      if (imported.length) console.log(`文档区块已检查 ${builtins.length} 套内置与 ${imported.length} 套本机 Typora 主题`)
    } finally {
      await output.close()
      await page.setViewportSize({ width: 1360, height: 860 })
    }
  }, 60_000)

  it('MCP 侧栏 stdio/HTTP 配置、调用前参数预览与显式许可、授权与待审建议', async () => {
    await mountTestHarness()

    expect(await page.locator('.yy-topbar-right .yy-tool-btn').allTextContents()).toEqual(['AI'])
    const view = page.locator('[data-menu="view"]')
    await view.focus()
    await page.keyboard.press('ArrowDown')
    await page.locator('.yy-menu-popover').getByRole('menuitem', { name: '协作侧栏', exact: true }).focus()
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    const mcpTab = page.locator('[data-right-tab="mcp"]')
    expect(await mcpTab.getAttribute('aria-selected')).toBe('true')
    expect(await mcpTab.evaluate(element => element === document.activeElement)).toBe(true)

    // Add stdio server
    await page.click('[data-mcp-action="toggle-form"]')
    await page.fill('.yy-mcp-pane .yy-config-card input[placeholder*="本地知识库"]', '本地文档服务')
    await page.fill('.yy-mcp-pane .yy-config-card input[placeholder*="docs-mcp"]', 'local-docs')
    await page.fill('.yy-mcp-pane .yy-config-card input[placeholder*="npx"]', 'npx')
    await page.fill('.yy-mcp-pane .yy-config-card input[placeholder*="server-filesystem"]', '-y @mcp/docs "./my notes"')
    await page.click('.yy-mcp-pane .yy-config-card button[type="submit"]')

    // Add HTTP server
    await page.click('[data-mcp-action="toggle-form"]')
    await page.click('[data-transport="http"]')
    await page.fill('.yy-mcp-pane .yy-config-card input[placeholder*="本地知识库"]', '远端检索')
    await page.fill('.yy-mcp-pane .yy-config-card input[placeholder*="docs-mcp"]', 'remote-http')
    await page.fill('.yy-mcp-pane .yy-config-card input[type="url"]', 'http://127.0.0.1:8787/mcp')
    await page.click('.yy-mcp-pane .yy-config-card button[type="submit"]')

    // Push connected MCP view with tools/resources/prompts + command + proposals
    await page.evaluate(() => {
      const { shell } = (window as unknown as Record<string, any>).__test
      shell.setMcp({
        workspaceAllowed: false,
        command: 'inkletter-mcp --workspace /ws',
        proposals: 2,
        result: '{"ok":true}',
        error: '',
        connections: [
          {
            server: { id: 'local-docs', name: '本地文档服务', transport: 'stdio', command: 'npx', args: ['-y', '@mcp/docs'] },
            status: 'connected',
            items: [
              {
                kind: 'tool',
                name: 'search_notes',
                title: '检索笔记',
                description: '按关键字检索笔记',
                schema: { type: 'object', properties: { keyword: { type: 'string', default: '页屿' } } },
              },
              { kind: 'resource', name: 'doc://readme', title: '说明文档' },
              { kind: 'prompt', name: 'summarize_doc', title: '总结模板' },
            ],
          },
        ],
      })
    })

    const collaboration = await openViewSubmenu('协作侧栏')
    const mcp = collaboration.getByRole('menuitemcheckbox', { name: /^MCP 工具与连接/ })
    expect(await mcp.getAttribute('aria-checked')).toBe('true')
    expect(await mcp.locator('.yy-count-badge').textContent()).toBe('2')
    expect(await collaboration.getByRole('menuitemcheckbox', { name: /^AI 写作助手/ }).getAttribute('aria-checked')).toBe('false')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')

    // Authorize workspace & open pending proposals
    await page.click('[data-mcp-action="authorize"]')
    await page.click('[data-mcp-action="open-proposal"]')

    // Select tool -> verify pre-call parameter preview & explicit consent gate
    await page.locator('[data-mcp-item="search_notes"]').click({ button: 'right' })
    await page.getByRole('menu', { name: 'MCP 项目操作' }).getByRole('menuitem', { name: '参数与调用' }).click()
    const beforeConsent = await page.evaluate(() => ({
      disabled: (document.querySelector('[data-mcp-action="confirm-call"]') as HTMLButtonElement).disabled,
      preview: document.querySelector('.yy-args-preview')?.textContent,
    }))
    expect(beforeConsent.disabled).toBe(true)
    expect(beforeConsent.preview).toContain('"keyword": "页屿"')

    // Edit args, verify explicit consent required, check consent, execute
    await page.fill('[aria-label="MCP 调用参数 JSON"]', '{"keyword":"架构","limit":3}')
    await page.check('[data-mcp-consent="true"]')
    await page.click('[data-mcp-action="confirm-call"]')

    const actions = await page.evaluate(() => (window as unknown as Record<string, any>).__test.actions)
    expect(actions).toContainEqual({
      type: 'mcp-config',
      server: { id: 'local-docs', name: '本地文档服务', transport: 'stdio', command: 'npx', args: ['-y', '@mcp/docs', './my notes'] },
    })
    expect(actions).toContainEqual({
      type: 'mcp-config',
      server: { id: 'remote-http', name: '远端检索', transport: 'http', url: 'http://127.0.0.1:8787/mcp' },
    })
    expect(actions).toContainEqual({ type: 'mcp-authorize', allow: true })
    expect(actions).toContainEqual({ type: 'mcp-next' })
    expect(actions).toContainEqual({
      type: 'mcp-call',
      id: 'local-docs',
      item: {
        kind: 'tool',
        name: 'search_notes',
        title: '检索笔记',
        description: '按关键字检索笔记',
        schema: { type: 'object', properties: { keyword: { type: 'string', default: '页屿' } } },
      },
      args: { keyword: '架构', limit: 3 },
    })
  })

  it('可配置快捷键录制、表单输入保护与 destroy 清理', async () => {
    await mountTestHarness()
    const modKey = platform() === 'darwin' ? 'Meta' : 'Control'

    // Record custom shortcut for file.save (Mod+Alt+S)
    await page.getByRole('menuitem', { name: '编辑', exact: true }).click()
    await page.getByRole('menuitem', { name: /快捷键设置/ }).click()
    await page.click('[data-shortcut-id="file.save"]')
    await page.keyboard.press(`${modKey}+Alt+s`)
    await page.keyboard.press('Escape')

    // Trigger custom shortcut
    await page.keyboard.press(`${modKey}+Alt+s`)

    // Format shortcut inside AI textarea must NOT fire format.bold
    await page.click('[data-toggle="ai"]')
    await page.focus('.yy-ai-composer textarea')
    await page.keyboard.press(`${modKey}+b`)

    // Format shortcut inside editor DOES fire format.bold
    await page.evaluate(() => {
      const { editor } = (window as unknown as Record<string, any>).__test
      editor.focus()
    })
    await page.keyboard.press(`${modKey}+b`)

    // Destroy shell and verify listeners/styles are removed
    const summary = await page.evaluate(() => {
      const { shell, actions } = (window as unknown as Record<string, any>).__test
      const countBeforeDestroy = actions.length
      const stored = localStorage.getItem('inkletter.shortcuts.v1')
      shell.destroy()
      return {
        stored,
        countBeforeDestroy,
        actions: [...actions],
        hasThemeStyleAfterDestroy: Boolean(document.querySelector('style[data-inkletter-theme]')),
      }
    })

    expect(summary.stored).toContain('Mod+Alt+S')
    expect(summary.actions).toContainEqual({ type: 'save' })
    expect(summary.actions.filter((a: { type: string }) => a.type === 'format')).toEqual([{ type: 'format', format: 'bold' }])
    expect(summary.hasThemeStyleAfterDestroy).toBe(false)

    // Keypress after destroy should not dispatch further actions
    await page.keyboard.press(`${modKey}+Alt+s`)
    const countAfterDestroy = await page.evaluate(() => (window as unknown as Record<string, any>).__test.actions.length)
    expect(countAfterDestroy).toBe(summary.countBeforeDestroy)
  })

  it('冷启动直开文件直接消费后端预读快照，不被 AI、插件或主题列表阻塞，且即时响应后续外部打开事件', async () => {
    await page.goto(`${baseUrl}/__ui_harness__`)
    await page.evaluate(`(async () => {
      const { mockIPC, mockWindows } = await import('/node_modules/@tauri-apps/api/mocks.js')
      const firstPath = '/ws/README.md'
      const secondPath = '/ws/README.en.md'
      const stats = window.__coldStart = { openDocumentCalls: 0, releasePending: null, pendingSecond: false }
      let initialReturned = false
      const never = () => new Promise(() => {})
      mockWindows('main')
      mockIPC((cmd, args) => {
        switch (cmd) {
          case 'settings_load': return { animations: false, autosave: false, theme: 'default' }
          // 刻意挂起非首屏必需的 AI、插件、主题与标题栏任务，验证直开文件完全不被阻塞。
          case 'theme_list':
          case 'plugin_list':
          case 'typora_theme_paths':
          case 'ai_settings':
          case 'ai_conversations':
          case 'titlebar_apply':
            return never()
          case 'document_window_request':
            if (!initialReturned) {
              initialReturned = true
              return {
                path: firstPath,
                file: {
                  path: firstPath, name: 'README.md', version: 'v1', bom: false,
                  text: '# 冷启动直开\\n\\n<p align="left"><b>简体中文</b> · <a href="README.en.md">English</a></p>',
                },
              }
            }
            if (stats.pendingSecond) {
              stats.pendingSecond = false
              return {
                path: secondPath,
                file: { path: secondPath, name: 'README.en.md', version: 'v2', bom: false, text: '# Second File' },
              }
            }
            return null
          case 'open_document':
            stats.openDocumentCalls++
            return { path: args.path, name: 'fallback.md', text: '# fallback', version: 'v0', bom: false }
          case 'settings_recent': return [args.path]
          case 'document_version': return 'v1'
          default: return null
        }
      }, { shouldMockEvents: true })
      await import('/src/main.ts')
    })()`)
    await page.locator('.yy-doc-title-text').getByText('README.md', { exact: true }).waitFor()
    await page.locator('#write .live-html-block-preview a[href="README.en.md"]').waitFor()
    expect(await page.evaluate('window.__coldStart.openDocumentCalls')).toBe(0)

    // 模拟 macOS Finder 在启动后派发 inkletter:document-open，验证无需等待 1.65s 定时轮询即刻切换。
    const started = Date.now()
    await page.evaluate(`(async () => {
      const { emit } = await import('/node_modules/@tauri-apps/api/event.js')
      window.__coldStart.pendingSecond = true
      await emit('inkletter:document-open', null)
    })()`)
    await page.locator('.yy-doc-title-text').getByText('README.en.md', { exact: true }).waitFor()
    expect(Date.now() - started).toBeLessThan(1000)
    expect(await page.evaluate('window.__coldStart.openDocumentCalls')).toBe(0)
  }, 15_000)

  it('移动端冷启动直开外部文档并渲染安全 HTML 块，热启动事件可立即切换', async () => {
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    try {
      await phone.addInitScript(() => {
        window.addEventListener('DOMContentLoaded', () => {
          document.body.dataset.mobileInit = '1'
        })
      })
      await phone.route(`${baseUrl}/mobile.html`, async route => {
        const response = await route.fetch()
        const body = await response.text()
        await route.fulfill({ response, body })
      })
      await phone.addInitScript(`(async () => {
        const { mockIPC } = await import('/node_modules/@tauri-apps/api/mocks.js')
        const first = {
          uri: 'content://files/README.md', name: 'README.md', version: '1', bom: false, writable: true,
          text: '# 移动直开\\n\\n<p align="left"><b>简体中文</b> · <a href="https://example.org">English</a></p>',
        }
        const second = {
          uri: 'content://files/NEXT.md', name: 'NEXT.md', version: '2', bom: false, writable: true,
          text: '# 热启动切换',
        }
        const state = window.__mobileLaunch = { calls: 0, secondReady: false, reads: 0 }
        mockIPC((cmd) => {
          if (cmd === 'android_load_session') return { theme: 'default', animations: false, mode: 'live' }
          if (cmd === 'android_insets') return { top: 0, bottom: 0, left: 0, right: 0 }
          if (cmd === 'android_launch_document') {
            state.calls++
            if (state.calls === 1) return first
            if (state.secondReady) { state.secondReady = false; return second }
            return null
          }
          if (cmd === 'android_read') { state.reads++; return first }
          return null
        })
      })()`)
      await phone.goto(`${baseUrl}/mobile.html`)
      await phone.locator('.yy-mobile-editor .yy-mobile-title').getByText('README.md', { exact: true }).waitFor()
      await phone.locator('#write .live-html-block-preview a[href="https://example.org"]').waitFor()
      expect(await phone.evaluate('window.__mobileLaunch.reads')).toBe(0)

      await phone.evaluate(() => {
        ;(window as unknown as Record<string, any>).__mobileLaunch.secondReady = true
        window.dispatchEvent(new Event('inkletter:android-open'))
      })
      await phone.locator('.yy-mobile-editor .yy-mobile-title').getByText('NEXT.md', { exact: true }).waitFor()
      expect(await phone.evaluate('window.__mobileLaunch.reads')).toBe(0)

      // 移动端操作列表入口也可打开「关于」页面并展示作者与开源地址。
      await phone.getByRole('button', { name: '更多操作', exact: true }).click()
      await phone.getByRole('region', { name: '文档操作' }).getByRole('button', { name: '关于', exact: true }).click()
      const aboutPage = phone.getByRole('region', { name: '关于墨笺' })
      await aboutPage.waitFor()
      expect(await aboutPage.innerText()).toContain('Lw (Lw5959)')
      expect(await aboutPage.getByRole('link', { name: 'https://github.com/Lw5959/inkletter-markdown' }).isVisible()).toBe(true)
      expect(await aboutPage.getByRole('link', { name: 'https://gitee.com/Lw5959/inkletter-markdown' }).isVisible()).toBe(true)
    } finally {
      await phone.close()
    }
  }, 15_000)

  it('帮助菜单提供「关于」展示作者与开源地址，主窗与原生子窗均等首帧就绪后再显示', async () => {
    await page.setViewportSize({ width: 560, height: 440 })
    await page.goto(`${baseUrl}/__ui_harness__`)
    await page.evaluate(`(async () => {
      const { mockIPC, mockWindows } = await import('/node_modules/@tauri-apps/api/mocks.js')
      const state = window.__aboutQa = { visited: [], shown: [], readyCount: 0 }
      mockWindows('main')
      mockIPC((cmd, args) => {
        if (cmd === 'settings_load') return { animations: false, autosave: false, theme: 'default' }
        if (cmd === 'plugin:app|version') return '0.2.35'
        if (cmd === 'visit_link') { state.visited.push(args.url); return null }
        if (cmd === 'desktop_panel_show') { state.shown.push(args); return null }
        if (cmd === 'document_window_ready') { state.readyCount++; return null }
        if (cmd === 'theme_list' || cmd === 'plugin_list' || cmd === 'typora_theme_paths') return []
        return null
      }, { shouldMockEvents: true })
      await import('/src/main.ts')
    })()`)

    await expect.poll(() => page.evaluate('window.__aboutQa.readyCount')).toBe(1)
    const editorOutlines = await page.evaluate(() => {
      const nodes = ['.yy-paper', '#write', '.cm-editor', '.cm-scroller', '.cm-content']
      return nodes.map(sel => {
        const el = document.querySelector<HTMLElement>(sel)
        return el ? getComputedStyle(el).outlineStyle : 'missing'
      })
    })
    expect(editorOutlines).toEqual(['none', 'none', 'none', 'none', 'none'])
    await page.getByRole('menuitem', { name: '帮助', exact: true }).click()
    const menu = page.getByRole('menu', { name: '帮助' })
    await menu.getByRole('menuitem', { name: '检查更新…' }).waitFor()
    await menu.getByRole('menuitem', { name: '关于', exact: true }).click()

    const dialog = page.getByRole('dialog', { name: '关于墨笺' })
    await dialog.waitFor()
    expect(await dialog.innerText()).toContain('Lw (Lw5959)')
    const fit = await dialog.evaluate(el => {
      const body = el.querySelector<HTMLElement>('.yy-about-body')!
      return {
        dialogOverflow: el.scrollHeight - el.clientHeight,
        bodyOverflow: body.scrollHeight - body.clientHeight,
      }
    })
    expect(fit.dialogOverflow).toBeLessThanOrEqual(1)
    expect(fit.bodyOverflow).toBeLessThanOrEqual(1)
    const github = dialog.getByRole('link', { name: 'https://github.com/Lw5959/inkletter-markdown' })
    const gitee = dialog.getByRole('link', { name: 'https://gitee.com/Lw5959/inkletter-markdown' })
    expect(await github.isVisible()).toBe(true)
    expect(await gitee.isVisible()).toBe(true)
    await github.click()
    await expect.poll(() => page.evaluate('window.__aboutQa.visited')).toEqual(['https://github.com/Lw5959/inkletter-markdown'])
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })

    // 确认模态弹窗不再调用 window.open，仅非模态工具窗走原生子窗并等挂载就绪后再显示。
    await page.evaluate(`(async () => {
      const { openDesktopWindow } = await import('/src/ui/desktop-window.ts')
      window.__INKLETTER_DESKTOP_WINDOWS__ = true
      const fakeDoc = document.implementation.createHTMLDocument('')
      const fakeWin = {
        document: fakeDoc,
        closed: false,
        focus() {},
        close() { this.closed = true },
        addEventListener() {},
        removeEventListener() {},
      }
      const origOpen = window.open
      let openCalls = 0
      window.open = () => { openCalls++; return fakeWin }
      try {
        const modalPanel = document.createElement('div')
        window.__aboutQa.modalPopup = openDesktopWindow(modalPanel, { title: '关于墨笺', width: 560, height: 460, modal: true, onClose() {} })
        window.__aboutQa.modalOpenCalls = openCalls
        const toolPanel = document.createElement('div')
        toolPanel.textContent = 'panel'
        const popup = openDesktopWindow(toolPanel, { title: '插件市场', width: 1110, height: 750, onClose() {} })
        window.__aboutQa.titleBeforeShow = fakeDoc.title
        window.__aboutQa.shownBeforeTick = window.__aboutQa.shown.length
        window.__aboutQa.hasPopup = Boolean(popup)
      } finally {
        window.open = origOpen
        delete window.__INKLETTER_DESKTOP_WINDOWS__
      }
    })()`)
    expect(await page.evaluate('window.__aboutQa.modalPopup')).toBeNull()
    expect(await page.evaluate('window.__aboutQa.modalOpenCalls')).toBe(0)
    expect(await page.evaluate('window.__aboutQa.hasPopup')).toBe(true)
    expect(await page.evaluate('window.__aboutQa.titleBeforeShow')).toBe('插件市场')
    expect(await page.evaluate('window.__aboutQa.shownBeforeTick')).toBe(0)
    await expect.poll(() => page.evaluate('window.__aboutQa.shown.length')).toBe(1)
    expect(await page.evaluate('window.__aboutQa.shown[0].title')).toBe('插件市场')
    await page.setViewportSize({ width: 1280, height: 800 })
  }, 15_000)
})
