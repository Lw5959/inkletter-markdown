import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium, webkit } from 'playwright-core'
import { createServer } from 'vite'

const isWebKit = process.argv.includes('--webkit')
const chrome = process.env.INKLETTER_CHROME || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium')
if (!isWebKit && !existsSync(chrome)) throw new Error('请用 INKLETTER_CHROME 指定 Chrome 可执行文件')
const server = await createServer({ server: { port: 0, strictPort: false } })
let browser
try {
  await server.listen()
  browser = isWebKit ? await webkit.launch() : await chromium.launch({ executablePath: chrome })
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(server.resolvedUrls.local[0] + 'src/editor/editor.css')
  await page.evaluate(async () => {
    const { createEditor, renderMarkdown } = await import('/src/editor/index.ts')
    const paper = document.createElement('main')
    paper.className = 'document-theme'
    paper.style.cssText = 'max-height: 450px; overflow:auto'
    const host = paper.appendChild(document.createElement('div'))
    document.body.replaceChildren(paper)
    window.assets = []
    window.links = []
    const sampleImage = (() => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 180 })
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#3b6b5d'
      ctx.fillRect(0, 0, 320, 180)
      return canvas.toDataURL('image/png')
    })()
    window.editor = createEditor(host, {
      onChange() {}, onSelectionChange() {},
      async onAssetPaste(file) { window.assets.push(file.name) },
      resolveImage(url) { return url.startsWith('docs/images/') ? sampleImage : url },
      onOpenLink(url) { window.links.push(url) },
    })
    window.renderMarkdown = renderMarkdown
  })
  const outcome = await page.evaluate(() => {
    const editor = window.editor
    const original = '# 😀中文\r\n\r第二行\n末尾\r\n'
    // 穷举端点覆盖 CRLF 内部、空行和代理对，验证原文语义与历史。
    for (let from = 0; from <= original.length; from++) {
      for (let to = from; to <= original.length; to++) {
        for (const insertion of ['', '新\r\n段\r\n', '\n', '\r']) {
          editor.setMarkdown(original)
          editor.replace(from, to, insertion)
          const expected = original.slice(0, from) + insertion + original.slice(to)
          if (editor.getMarkdown() !== expected) throw Error(JSON.stringify({ from, to, insertion, expected, got: editor.getMarkdown() }))
          editor.undo()
          if (editor.getMarkdown() !== original) throw Error('撤销有损')
          editor.redo()
          if (editor.getMarkdown() !== expected) throw Error('重做有损')
        }
      }
    }

    editor.setMarkdown(original)
    editor.select({ anchor: original.length, head: 8 })
    editor.setMode('source')
    editor.setMode('live')
    const selected = editor.getSelection()
    const field = document.querySelector('.cm-content')
    const transfer = new DataTransfer()
    field.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: transfer }))
    const copied = transfer.getData('text/plain')
    editor.select({ anchor: 0, head: original.length })
    field.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }))
    const pasted = editor.getMarkdown()
    editor.undo()
    const afterUndo = editor.getMarkdown()
    const files = new DataTransfer()
    files.items.add(new File(['图'], 'sample.png', { type: 'image/png' }))
    field.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: files }))
    editor.setPresentation({ focus: true, typewriter: true, spellcheck: true, readonly: true })
    editor.replace(0, 1, '锁定')
    const locked = editor.getMarkdown()
    const presentation = [field.spellcheck, field.isContentEditable, document.querySelector('#write').classList.contains('editor-focus')]
    editor.setPresentation({ focus: false, typewriter: false, spellcheck: false })
    editor.setMarkdown('**旧**\r\n## [链接](https://example.org/)\r尾')
    const outline = editor.getOutline()
    editor.select({ anchor: 5, head: 0 })
    editor.format('bold')
    const formatted = editor.getMarkdown()
    const formattedSelection = editor.getSelection()
    editor.setMode('source')
    editor.undo()
    const formattedUndo = editor.getMarkdown()
    return { original, selected, copied, pasted, afterUndo, locked, presentation, outline, formatted, formattedSelection, formattedUndo }
  })
  assert.deepEqual(outcome.selected, { anchor: outcome.original.length, head: 8 })
  assert.equal(outcome.copied, outcome.original.slice(8))
  assert.equal(outcome.pasted, outcome.copied)
  assert.equal(outcome.afterUndo, outcome.original)
  assert.equal(outcome.locked, outcome.original)
  assert.deepEqual(outcome.presentation, [true, false, true])
  assert.equal(outcome.outline[0].from, 7)
  assert.equal(outcome.formatted, '旧\r\n## [链接](https://example.org/)\r尾')
  assert.deepEqual(outcome.formattedSelection, { anchor: 1, head: 0 })
  assert.match(outcome.formattedUndo, /^\*\*旧\*\*/)
  assert.deepEqual(await page.evaluate(() => window.assets), ['sample.png'])

  await page.evaluate(() => {
    const theme = document.createElement('style')
    theme.textContent = '.document-theme #write h1 { color: rgb(32, 82, 72); }'
    document.head.append(theme)
    window.editor.setMarkdown('# 标题\r\n\n- [ ] 任务\r\n- 无序条目\r\n\n[链接](https://example.org)\n\n[TOC]\n')
    window.editor.setMode('live')
    const end = window.editor.getMarkdown().length
    window.editor.select({ anchor: end, head: end })
  })
  assert.equal(await page.locator('#write h1').evaluate(heading => getComputedStyle(heading).color), 'rgb(32, 82, 72)')
  assert.equal(await page.locator('#write .live-bullet svg').count(), 1)
  await page.locator('#write input[type=checkbox]').click()
  assert.match(await page.evaluate(() => window.editor.getMarkdown()), /- \[x\] 任务/)
  assert.equal(await page.locator('#write input[checked]').count(), 1)
  await page.locator('[data-markdown-url]').dispatchEvent('click', { ctrlKey: true })
  assert.deepEqual(await page.evaluate(() => window.links), ['https://example.org'])
  await page.locator('.live-toc a').click()
  assert.deepEqual(await page.evaluate(() => window.editor.getSelection()), { anchor: 0, head: 0 })
  await page.keyboard.insertText('新')
  assert.match(await page.evaluate(() => window.editor.getMarkdown()), /^# 新标题/)
  await page.locator('#write h1').getByText('新标题', { exact: true }).waitFor()

  await page.evaluate(() => {
    window.editor.setMarkdown('甲\r\n乙')
    window.editor.select({ anchor: 2, head: 2 })
    window.editor.replace(0, 1, '新文')
    window.editor.setMode('source')
    window.editor.undo()
  })
  assert.deepEqual(await page.evaluate(() => window.editor.getSelection()), { anchor: 2, head: 2 })

  const links = '[快速上手](文档/快速上手.md) → [指南][guide]。\r\n\r\n' +
    '> [跨行\r\n> 链接](其他说明.md) 之后还有正文。\r\n\r\n[guide]: https://example.org/guide'
  await page.evaluate(text => { window.editor.setMode('live'); window.editor.setMarkdown(text); window.editor.focus() }, links)
  const content = page.locator('#write .cm-content')
  const firstLink = content.getByRole('link', { name: '快速上手' })
  await firstLink.waitFor()
  await content.getByRole('link', { name: '跨行 链接' }).waitFor()
  assert.equal(await content.locator('.live-media-source').count(), 0)
  assert.doesNotMatch(await content.innerText(), /快速上手\.md|其他说明\.md|\[指南\]/)
  assert.ok((await content.locator('.live-quote').first().evaluate(line => parseFloat(getComputedStyle(line).paddingInlineStart))) > 0)
  await page.keyboard.press('ArrowRight')
  assert.equal(await content.locator('.live-media-source').innerText(), '[快速上手](文档/快速上手.md)')
  await page.keyboard.press('ArrowLeft')
  await firstLink.waitFor()
  await firstLink.click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] })
  assert.equal(await page.evaluate(() => decodeURI(window.links.at(-1))), '文档/快速上手.md')
  await content.getByRole('link', { name: '指南', exact: true }).click()
  assert.equal(await content.locator('.live-media-source').innerText(), '[指南][guide]')
  await content.getByRole('link', { name: '打开链接' }).click()
  assert.equal(await page.evaluate(() => window.links.at(-1)), 'https://example.org/guide')
  assert.equal(await page.evaluate(() => window.editor.getMarkdown()), links)

  const formula = String.raw`\(a+b\)`
  const math = `$$\nx^2+y^2\n$$\n\n> 行内公式 ${formula}。\n\n文末`
  await page.evaluate(text => window.editor.setMarkdown(text), math)
  await content.locator('.live-block-preview math').waitFor()
  assert.doesNotMatch(await content.innerText(), /\$\$/)
  await content.locator('.live-inline-preview math').click()
  assert.equal(await content.locator('.live-media-source').innerText(), formula)
  await content.getByText('文末', { exact: true }).click()
  await content.locator('.live-inline-preview math').waitFor()
  await content.locator('.live-block-preview math').click()
  assert.match(await content.innerText(), /\$\$\nx\^2\+y\^2\n\$\$/)
  assert.equal(await page.evaluate(() => window.editor.getMarkdown()), math)

  const blocks = '# 块级编辑\n\n| 任务 | 状态 |\n| ---- | ---- |\n| 主题接口 | 就绪 |\n' +
    '| 资料 | [指南](https://example.org/table) |\n\n```js\nconst value = 42\n```\n\n末尾'
  await page.evaluate(source => {
    window.editor.setMode('live')
    window.editor.setMarkdown(source)
  }, blocks)
  await page.locator('#write table').waitFor()
  await page.locator('#write pre code').waitFor()
  assert.doesNotMatch(await page.locator('#write .cm-content').innerText(), /\| 任务|[`]{3}js/)
  await page.evaluate(() => {
    const from = window.editor.getMarkdown().indexOf('| 主题接口')
    window.editor.select({ anchor: from, head: from })
  })
  await page.locator('#write table').waitFor()
  await page.locator('#write table td').first().click()
  await page.locator('#write table .live-cell-editor .cm-content').waitFor()
  await page.keyboard.press('End')
  await page.keyboard.insertText('已对照|确认')
  assert.equal(await page.evaluate(() => window.editor.getMarkdown()), blocks.replace('主题接口', '主题接口已对照\\|确认'))
  await page.keyboard.press('Escape')
  assert.doesNotMatch(await page.locator('#write .cm-content').innerText(), /\| 任务|[`]{3}js/)
  await page.evaluate(() => window.editor.undo())
  assert.equal(await page.evaluate(() => window.editor.getMarkdown()), blocks)
  await page.locator('#write table').waitFor()
  await page.getByRole('cell', { name: '指南' }).click()
  const cellEditor = page.locator('#write .live-cell-editor')
  await cellEditor.getByRole('link', { name: '指南' }).click()
  assert.equal(await cellEditor.locator('.live-media-source').innerText(), '[指南](https://example.org/table)')
  await cellEditor.getByRole('link', { name: '打开链接' }).click()
  assert.equal(await page.evaluate(() => window.links.at(-1)), 'https://example.org/table')
  await page.keyboard.press('Escape')

  const html = await page.evaluate(() => window.renderMarkdown([
    '```mermaid\nflowchart TD\n  A --> B\n```',
    '```sequence\nAlice->Bob: 你好\n```',
    '```flowchart\na=>start: 开始\nb=>end: 结束\na->b\n```',
    '```mermaid\n%%{init: {\\"securityLevel\\": \\"loose\\"}}%%\nflowchart TD\n  A --> B\n```',
  ].join('\n\n')))
  assert.equal((html.match(/<svg /g) ?? []).length, 3)
  assert.match(html, /language-mermaid/)
  assert.doesNotMatch(html, /foreignObject|<script/)

  await page.evaluate(() => {
    window.editor.setMarkdown('```mermaid\nflowchart LR\n  A[开始] --> B[完成]\n```\n\n流程结束')
  })
  const graph = page.locator('#write .markdown-diagram > svg.flowchart')
  await graph.waitFor()
  const diagram = await graph.evaluate(svg => {
    const box = svg.getBoundingClientRect()
    const figure = svg.parentElement.getBoundingClientRect()
    const rect = svg.querySelector('.node rect.label-container').getBoundingClientRect()
    const label = svg.querySelector('.node text').getBoundingClientRect()
    const center = ({ left, width }) => left + width / 2
    return { width: box.width, graphOffset: center(box) - center(figure), labelOffset: center(label) - center(rect) }
  })
  assert.ok(diagram.width >= 180 && diagram.width < 300, JSON.stringify(diagram))
  assert.ok(Math.abs(diagram.graphOffset) < 1 && Math.abs(diagram.labelOffset) < 1, JSON.stringify(diagram))
  assert.doesNotMatch(await page.locator('#write .cm-content').innerText(), /```mermaid/)
  await graph.click()
  await page.locator('#write .cm-line').getByText('```mermaid', { exact: true }).waitFor()
  await graph.waitFor()
  const oldGraph = await page.evaluate(() => window.editor.getMarkdown())
  const labelAt = oldGraph.indexOf('完成')
  await page.evaluate(at => window.editor.select({ anchor: at, head: at + '完成'.length }), labelAt)
  await page.keyboard.insertText('复核')
  await graph.getByText('复核', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => window.editor.getMarkdown()), oldGraph.replace('完成', '复核'))
  await page.evaluate(() => { window.editor.undo(); window.editor.select({ anchor: 0, head: 0 }) })
  await graph.getByText('完成', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => window.editor.getMarkdown()), oldGraph)
  assert.doesNotMatch(await page.locator('#write .cm-content').innerText(), /```mermaid/)

  const htmlDoc = [
    '# Xiaomi Pad 5 Pro (`elish`)',
    '',
    '<p align="left">',
    '  <b>简体中文</b> · <a href="README.en.md">English</a>',
    '</p>',
    '',
    '<table>',
    '  <tr>',
    '    <td align="center" width="46%" rowspan="2">',
    '      <img src="docs/images/device.png" alt="设备参数" width="100%" />',
    '      <br />',
    '      <sub><b>设置 -> 我的设备</b><br /><code>6.18.32</code></sub>',
    '    </td>',
    '    <td align="center" width="54%">',
    '      <img src="docs/images/desktop.png" alt="横屏桌面" width="100%" />',
    '      <br />',
    '      <sub><b>横屏桌面</b></sub>',
    '    </td>',
    '  </tr>',
    '  <tr>',
    '    <td align="center" width="54%">',
    '      <img src="docs/images/blur.png" alt="毛玻璃" width="100%" />',
    '      <br />',
    '      <sub><b>控制中心</b></sub>',
    '    </td>',
    '  </tr>',
    '  <tr>',
    '    <td align="center" colspan="2">',
    '      <img src="docs/images/splash.png" alt="开机画面" width="68%" />',
    '      <br />',
    '      <sub><b>引导交接</b></sub>',
    '    </td>',
    '  </tr>',
    '</table>',
    '',
    '<details>',
    '<summary>展开细节</summary>',
    '',
    '**Markdown 内容**',
    '',
    '</details>',
    '',
    '行内 <b>粗体</b>、<kbd>Ctrl</kbd>、<u>下划线</u>、第一行<br />第二行，泛型 Vec<u8> 保持原文。',
    '',
    '<script>window.__xssRan = true</script>',
  ].join('\n')
  await page.evaluate(source => {
    window.editor.setMode('live')
    window.editor.setMarkdown(source)
    window.editor.select({ anchor: 0, head: 0 })
  }, htmlDoc)
  const htmlBlocks = content.locator('.live-html-block-preview')
  await htmlBlocks.nth(1).waitFor()
  await content.locator('.live-html-block-preview table img').first().waitFor()
  const renderedHtml = await page.evaluate(async () => {
    const imgs = [...document.querySelectorAll('#write .live-html-block-preview table img')]
    await Promise.all(imgs.map(img => img.decode()))
    const writeWidth = document.querySelector('#write').getBoundingClientRect().width
    const table = document.querySelector('#write .live-html-block-preview table')
    const rowspanCell = table.querySelector('td[rowspan="2"]')
    const singleCell = table.querySelectorAll('tr')[0].querySelectorAll('td')[1]
    return {
      text: document.querySelector('#write .cm-content').innerText,
      pAlign: document.querySelector('#write .live-html-block-preview p')?.getAttribute('align'),
      colspan: table.querySelector('td[colspan="2"]')?.getAttribute('colspan'),
      tableFits: table.getBoundingClientRect().width <= writeWidth + 1,
      rowspanTaller: rowspanCell.getBoundingClientRect().height > singleCell.getBoundingClientRect().height,
      loadedImages: imgs.filter(img => img.naturalWidth > 0 && img.getBoundingClientRect().width > 0).length,
      xssRan: Boolean(window.__xssRan),
    }
  })
  assert.equal(renderedHtml.pAlign, 'left')
  assert.equal(renderedHtml.colspan, '2')
  assert.ok(renderedHtml.tableFits)
  assert.ok(renderedHtml.rowspanTaller)
  assert.equal(renderedHtml.loadedImages, 4)
  assert.equal(renderedHtml.xssRan, false)
  assert.doesNotMatch(renderedHtml.text, /<p align="left">|<table>|<td align=/)
  await htmlBlocks.first().getByRole('link', { name: 'English' }).click()
  assert.equal(await page.evaluate(() => window.links.at(-1)), 'README.en.md')
  await htmlBlocks.first().getByText('简体中文', { exact: true }).click()
  await content.locator('.cm-line').getByText('<p align="left">', { exact: true }).waitFor()
  await page.evaluate(() => window.editor.select({ anchor: 0, head: 0 }))
  await htmlBlocks.first().getByRole('link', { name: 'English' }).waitFor()

  // 滚动到文档底部，验证虚拟视窗之外的跨空行 <details> 容器与行内 HTML 正常挂载。
  await page.evaluate(() => {
    const paper = document.querySelector('.document-theme')
    paper.scrollTop = paper.scrollHeight
  })
  const detailsBlock = content.locator('.live-html-block-preview details')
  await detailsBlock.waitFor()
  await content.locator('.live-html-preview b').waitFor()
  const lowerHtml = await page.evaluate(() => ({
    text: document.querySelector('#write .cm-content').innerText,
    inlineBold: document.querySelector('#write .live-html-preview b')?.textContent,
    inlineKbd: document.querySelector('#write .live-html-preview kbd')?.textContent,
    inlineUnderline: document.querySelector('#write .live-html-preview u')?.textContent,
    hasBr: Boolean(document.querySelector('#write .live-html-preview br')),
    xssRan: Boolean(window.__xssRan),
  }))
  assert.equal(lowerHtml.inlineBold, '粗体')
  assert.equal(lowerHtml.inlineKbd, 'Ctrl')
  assert.equal(lowerHtml.inlineUnderline, '下划线')
  assert.ok(lowerHtml.hasBr)
  assert.equal(lowerHtml.xssRan, false)
  assert.match(lowerHtml.text, /Vec<u8>/)
  await detailsBlock.locator('summary').click()
  assert.equal(await detailsBlock.evaluate(el => el.open), true)
  await content.locator('.live-html-preview b').click()
  assert.equal(await content.locator('.live-media-source').innerText(), '<b>粗体</b>')
  assert.equal(await page.evaluate(() => window.editor.getMarkdown()), htmlDoc)

  if (!isWebKit) {
    await page.evaluate(() => {
      window.editor.setMarkdown('# 标题\r\n\n')
      window.editor.setMode('live')
      window.editor.select({ anchor: 7, head: 7 })
      window.editor.focus()
    })
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 })
    await cdp.send('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 })
    await cdp.send('Input.insertText', { text: '中文' })
    assert.equal(await page.evaluate(() => window.editor.getMarkdown()), '# 标题\r\n\n中文')
    await page.evaluate(() => { window.editor.setMode('source'); window.editor.undo() })
    assert.equal(await page.evaluate(() => window.editor.getMarkdown()), '# 标题\r\n\n')
  }

  const long = await page.evaluate(() => {
    const sample = '# 长文档\r\n\n' + '用于检查长文档的 Markdown 行。\r\n\n'.repeat(170_000)
    const start = performance.now()
    const editor = window.editor
    editor.setMarkdown(sample)
    const openMs = Math.round(performance.now() - start)
    editor.setMode('live')
    const lines = document.querySelectorAll('.cm-line').length
    editor.select({ anchor: sample.length, head: sample.length })
    editor.replace(sample.length, sample.length, '尾')
    return { openMs, lines, size: new Blob([sample]).size, exact: editor.getMarkdown() === sample + '尾' }
  })
  assert.ok(long.lines < 200)
  assert.ok(long.exact)
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ engine: isWebKit ? 'WebKit' : 'Chrome', ...long }))
} finally {
  await browser?.close()
  await server.close()
}
