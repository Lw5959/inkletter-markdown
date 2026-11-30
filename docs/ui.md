# 页屿桌面界面设计说明

## 布局和默认主题

- 默认浅色使用白底、近黑正文和灰色控件。宽屏打开时显示左侧大纲，工作区打开后显示文件树。默认主题根据系统外观切换，也可从「视图 → 文档主题」恢复。导入深色主题后，原生标题栏、菜单、两侧栏、状态栏和弹窗同步切换为深色。
- 顶栏提供 AI 快捷入口。「视图 → 协作侧栏」中可打开 AI 或 MCP，并查看 MCP 待审建议的数量。
- 顶栏放置导航开关、主菜单、当前文件名、实时/源码和 AI 入口。快捷键设置位于编辑菜单，主题与 MCP 可从视图菜单打开。
- 文档区使用系统字体。实时模式显示格式结果，光标进入表格、公式或代码块后可直接编辑原文。编辑、只读与导出共用文档基础排版。导入主题的样式规则作用于正文，窗口通过其背景色或色彩模式匹配明暗。
- 底栏显示操作反馈、编辑状态和统计。空文档保持安静，右栏在需要时展开。

## 2. 模块划分（`src/ui/`）

| 文件 | 职责 |
|---|---|
| `src/ui/index.ts` | 公开入口 `mountShell(root, actions)`，协调状态推送、主题样式注入、拖放图片、全局快捷键分发与 `destroy()` 清理 |
| `src/ui/menus.ts` | 文件 / 编辑 / 格式 / 视图四套菜单，涵盖导出、编辑格式和图片策略及方向键/Esc 菜单导航 |
| `src/ui/left-panel.ts` | 工作区文件树、行操作、图片预览入口、大纲筛选跳转、跨文件检索（含正则切换） |
| `src/ui/context-menu.ts` | 桌面右键菜单的指针、键盘和焦点管理，支持同源原生子窗口 |
| `src/ui/editor-menu.ts` | 文档编辑、链接和图片的右键操作入口 |
| `src/ui/find-bar.ts` | 浮动文内查找替换条（大小写、全词、正则、上一个/下一个、替换/全部替换，Esc 返回编辑器焦点） |
| `src/ui/ai-panel.ts` | 对话、九类写作操作、可展开的全文上下文预览、生成与差异审阅 |
| `src/ui/ai-settings.ts` | 多供应商与多模型管理、三个协议及凭据设置、默认提示词查看和编辑 |
| `src/ui/choice-picker.ts` | 自定义模型、协议、上下文和写作操作菜单，支持方向键浏览及 Esc 关闭 |
| `src/ui/plugins.ts` | 插件安装、启停、卸载和命令入口 |
| `src/ui/mcp-panel.ts` | MCP 本地 `stdio` / 远端 `http` 配置、连接状态管理、工具/资源/提示词浏览、**调用前参数预览与显式许可门控**、工作区授权、复制启动命令、打开待审建议 |
| `src/ui/dialogs.ts` | 焦点陷阱弹窗管理器：快速打开面板、快捷键录制设置、文件创建/重命名/废纸篓确认弹窗 |
| `src/ui/shortcuts.ts` | 跨平台（macOS `⌘` / 其余 `Ctrl`）快捷键注册表、冲突检测与 `localStorage`（`inkletter.shortcuts.v1`）持久化 |
| `src/ui/helpers.ts` | 文件树扁平化与模糊匹配、差异 hunk 分组、CLI 参数引号解析、JSON Schema 初始参数生成与剪贴板工具 |
| `src/ui/icons.ts` | 零外链纯本地内联 SVG 图标集 |
| `src/ui/shell.css` | 中性色界面与跨 WebView 样式隔离 |
| `src/ui/motion.css` | 左右侧栏的宽度过渡、菜单与弹窗动效、减少动态效果偏好 |

## 3. 主题隔离与滚动容器行为

- 界面在 `document.head` 尾部维护独立的 `<style data-inkletter-theme="true">`，在 `setThemes(themes, active)` 时写入当前激活主题的 `styles.join('\n')`。
- 文档滚动容器从共享的 `src/editor/document.css` 读取默认底色与文字色。样式采用零优先级，导入主题可覆盖这些值。
- 所有界面外壳均使用 `.yy-shell .yy-chrome` 命名空间与 `--yy-*` 自定义属性，导入主题切换窗口颜色时保留操作入口和布局。
- `setState` 会同步更新 `.yy-paper.document-theme` 的 `data-mode`、`data-focus`、`data-typewriter`、`data-spellcheck`、`data-readonly`、`data-editable` 和 `aria-readonly`，配合打字机模式底部留白及只读状态提示。

## 4. 键盘与焦点策略

- 窗口级快捷键由 `src/ui/index.ts` 统一监听并在 `destroy()` 时释放，不依赖 `src/main.ts` 的按键监听。
- 全面规避输入法组合期（`event.isComposing || event.keyCode === 229`）。
- 区分全局快捷键与 `editorOnly` 格式快捷键：当焦点位于 AI 输入框、MCP JSON 参数框、查找框或弹窗表单时，不会误触文档格式命令。
- 弹窗支持 `Tab`/`Shift+Tab` 焦点循环，`Escape` 关闭后恢复原焦点或回落到编辑器 `#write`；查找条与快速打开在确认/关闭后自动归还编辑器焦点。
- 侧栏收起开始时立即退出键盘导航。如果焦点位于侧栏内，会回到编辑器。`settings.json` 中的 `animations` 保存菜单的选择，系统 `prefers-reduced-motion` 优先关闭动效。
- 全部快捷键支持在「快捷键设置」中实时录制、冲突提示、单条清除/重置与恢复默认，并持久化到 `localStorage`。

## 5. AI 与 MCP 安全交互约束

- AI 上下文在输入框上方显示完整文本，可展开、收起或移除。
- 供应商和模型选择记入 `ai.json`，文件只保存密钥引用。一次请求固定使用提交时选择的供应商和模型。不同供应商的对话分开保留，防止把先前服务的会话发送给另一个服务。
- AI、MCP 和插件共用差异审阅，可应用全部、逐段应用或忽略。MCP 与插件的新建议会自动打开审阅侧栏。
- **MCP 调用显式许可**：点击任何工具/资源/提示词不会直接执行，而是打开调用审阅卡，实时校验并展示即将发送的格式化 JSON 参数，必须显式勾选确认后才解锁「确认许可并调用」按钮并派发 `mcp-call`。
