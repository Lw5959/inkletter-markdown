import { describe, expect, it } from 'vitest'
import postcss from 'postcss'
import { renderMarkdown, safeUrl } from '../src/editor/render'
import { diagramSource } from '../src/editor/diagrams'
import { applyFormat } from '../src/editor/formats'
import { outlineMarkdown } from '../src/editor/outline'
import { scopeTheme } from '../src/themes'
import { parser } from '@lezer/markdown'
import { markdownSyntax } from '../src/editor/syntax'

describe('Markdown HTML 导出', () => {
  it('渲染混合换行、YAML、标题目录、表格、任务、脚注、高亮和 LaTeX', async () => {
    const source = [
      '---\rtitle: 测试\r---', '[TOC]', '# 同名', '# 同名',
      '| 甲 | 乙 |\n| -- | -- |\n| 1 | 2 |', '- [x] 完成',
      '文字[^note]', '[^note]: 说明', '```js\nconst n = 42;\n```',
      '$x^2$', '$$\n\\frac{a}{b}\n$$', '<u>下划线</u>',
    ].join('\r\n\n')
    const html = await renderMarkdown(source)
    for (const expected of [
      'class="yaml-frontmatter md-meta-block"', 'class="md-toc-inner" href="#同名-2"', '<h1 id="同名">同名</h1>', '<table>',
      'class="task-list-item md-task-list-item"', 'type="checkbox"', 'checked', 'class="footnotes"',
      'class="md-fences"', 'hljs-keyword', '<msup>', '<mfrac>', '<u>下划线</u>',
    ]) expect(html).toContain(expected)
  })

  it('保留可用链接与解析后的图片，阻断脚本、事件属性和危险 URL', async () => {
    const html = await renderMarkdown([
      '[安全](https://example.org)', '[危险](javascript:alert(1))',
      '<script>alert(1)</script>', '<img src="bad" onerror="alert(1)">',
      '![本机](foo.png) ![拒绝](bar.png)',
    ].join('\n\n'), {
      resolveImage: url => url === 'foo.png' ? 'asset://localhost/foo.png' : 'java\tscript:alert(1)',
    })
    expect(html).toContain('href="https://example.org"')
    expect(html).toContain('src="asset://localhost/foo.png"')
    expect(html).toContain('src="bar.png"')
    expect(html).not.toMatch(/<script|<img[^>]*onerror|(?:href|src)="javascript:/)
  })

  it('YAML 不进入标题目录，实时装饰和 HTML 识别扩展标记', async () => {
    const source = '---\r\ntitle: 元数据\r\n---\r\n\r\n# 正文\r\n\r\n[TOC]\r\n\r\n==重点== H~2~O 2^3^ :smile:\r\n\r\n- [x] 任务'
    expect(outlineMarkdown(source)).toEqual([{ level: 1, title: '正文', from: source.indexOf('# 正文'), id: '正文' }])
    const nodes = parser.configure(markdownSyntax).parse(source.replaceAll('\r\n', '\n')).toString()
    for (const node of ['Highlight', 'Subscript', 'Superscript', 'Emoji']) expect(nodes).toContain(node)
    const html = await renderMarkdown(source)
    for (const part of ['<mark>重点</mark>', 'H<sub>2</sub>O', '2<sup>3</sup>', '😄', '<input type="checkbox"']) {
      expect(html).toContain(part)
    }
    expect(html).not.toContain('[TOC]')
    expect(html).not.toContain('&lt;input')
  })

  it('转换旧式流程图和时序图，并保留无法转换的流程图源码', async () => {
    expect(diagramSource('flowchart', 'a=>start: 开始\nb=>condition: 好吗\na->b\nb(yes)->a'))
      .toContain('b --> |yes| a')
    expect(diagramSource('sequence', 'Title: 测试\nAlice->Bob: 你好')).toContain('Alice->>Bob: 你好')
    const unknown = 'unknown=>unsupported: 保留'
    expect(await renderMarkdown('```flowchart\n' + unknown + '\n```')).toContain('unknown=&gt;unsupported: 保留')
  })

  it('拒绝协议相对地址和 SVG data URI，剥离含围栏的 YAML，正确切换行内代码与主题作用域', async () => {
    expect(safeUrl('//evil.example/x')).toBe(false)
    expect(safeUrl('//evil.example/a.png', true)).toBe(false)
    expect(safeUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', true)).toBe(false)
    expect(safeUrl('data:image/png;base64,iVBORw0KGgo=', true)).toBe(true)

    const html = await renderMarkdown('[相对协议](//evil.example/x) ![](//evil.example/a.png)')
    expect(html).not.toContain('//evil.example')

    const yamlWithFence = '---\nnote: "```"\n---\n# 标题一\n'
    expect(outlineMarkdown(yamlWithFence)).toEqual([
      { level: 1, title: '标题一', from: yamlWithFence.indexOf('# 标题一'), id: '标题一' },
    ])

    expect(applyFormat('inline-code', '`foo`', '\n').text).toBe('foo')
    expect(applyFormat('inline-code', '`` `foo` ``', '\n').text).toBe('`foo`')
    expect(applyFormat('inline-code', 'a`b', '\n').text).toBe('`` a`b ``')
    expect(applyFormat('clear', '***==重点==*** H~2~O 2^3^', '\n').text).toBe('重点 H2O 23')

    const scoped = scopeTheme(postcss.parse('@property --x { syntax: "*"; } @page { margin: 0; } .card { color: red; &:hover { color: blue; } }'))
    expect(scoped).not.toContain('@property')
    expect(scoped).not.toContain('@page')
    expect(scoped).toContain('.document-theme .card')
    expect(scoped).toContain('&:hover')
    expect(scoped).not.toContain('.document-theme &:hover')
  })

  it('渲染文档中的安全 HTML 块与行内标签，解析 HTML 图片并继续拦截危险内容', async () => {
    const resolvedCalls: string[] = []
    const source = [
      '<p align="left">\n  <b>简体中文</b> · <a href="README.en.md">English</a>\n</p>',
      '<table>\n  <tr>\n    <td align="center" width="46%" rowspan="2">\n      <img src="docs/images/device.png" alt="设备" width="100%" />\n      <br />\n      <sub><b>参数</b><br /><code>6.18.32</code></sub>\n    </td>\n    <td align="center" width="54%">右侧</td>\n  </tr>\n  <tr>\n    <td align="center" colspan="2"><img src="docs/images/splash.png" width="68%" /></td>\n  </tr>\n</table>',
      '![重复复用](docs/images/device.png)',
      '<details open>\n<summary>展开</summary>\n\n**加粗**内容\n\n</details>',
      '<P ALIGN="center"><B>大写标签</B></P>',
      '<SCRIPT>alert(1)</SCRIPT><STYLE>body{display:none}</STYLE>',
      '<img src="docs/images/device.png" ONERROR="alert(1)" />',
      '<input type="text" value="blocked" />',
      '<a href="javascript:alert(1)">脚本链接</a> <a href="//evil.example/x">协议相对</a>',
    ].join('\n\n')
    const html = await renderMarkdown(source, {
      resolveImage: url => {
        resolvedCalls.push(url)
        return `data:image/png;base64,${Buffer.from(url).toString('base64')}`
      },
    })
    expect(html).toContain('<p align="left">')
    expect(html).toContain('<b>简体中文</b>')
    expect(html).toContain('<a href="README.en.md">English</a>')
    expect(html).toContain('<td align="center" width="46%" rowspan="2">')
    expect(html).toContain('<td align="center" colspan="2">')
    expect(html).toContain('width="100%"')
    expect(html).toContain('width="68%"')
    expect(html).toContain('<sub><b>参数</b><br /><code>6.18.32</code></sub>')
    expect(html).toContain('<details open>\n<summary>展开</summary>')
    expect(html).toContain('<strong>加粗</strong>')
    expect(html).toContain('<p align="center"><b>大写标签</b></p>')
    // Markdown 图片与多处 HTML <img> 共用同一解析缓存。
    expect(resolvedCalls).toEqual(['docs/images/device.png', 'docs/images/splash.png'])
    expect(html).not.toMatch(/<script|<style|alert\(1\)|display:none|onerror|<input|javascript:|\/\/evil\.example/i)

    // 外部发布说明与 AI 回复可通过 allowHtml: false 维持原始 HTML 按文本显示。
    const restricted = await renderMarkdown('<b>原始 HTML</b>\n\n<u>保留下划线</u>', { allowHtml: false })
    expect(restricted).toContain('&lt;b&gt;原始 HTML&lt;/b&gt;')
    expect(restricted).toContain('<u>保留下划线</u>')
  })
})
