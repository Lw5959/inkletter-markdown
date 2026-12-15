# 验收与性能

## 0.2.39 标签、图片与慢启动（2026-12-15）

- macOS 27.3 Apple Silicon：`lsd` 的 `com.apple.launchservices:db` 日志在 `_CSStoreCreateWithURL` 中报告 `NSCocoaErrorDomain 260` / `ENOENT`。当前账户的 `com.apple.LaunchServices.dv/SystemDataOnly-com.apple.LaunchServices-…-v2.csstore` 缺失，主索引完好。WebContent 在加载前两次等待 Launch Services 更新，各约 5 秒。应用本身不修改系统索引。
- 修复前：`startup` 从新进程打开带 BOM 和混合换行的 Markdown。632 ms 时原生文本视图已接收中文及表情，10,546 ms 时正式编辑器接手，验证 UTF-16 光标、一次撤销、原始换行和磁盘内容。`finder-open` 首份文档就绪 11,174 ms，另一次 `measure` 从进程启动到 WebKit 帧耗时 22,877 ms。
- 备份偏好并重建当前用户的 Launch Services 注册索引后，`lsd` 记录 `Saved system content database`，WebKit 记录 `Received Launch Services database`，不再超时。`startup` 正式编辑器就绪 546 ms，`finder-open` 首份文档就绪 613 ms。再次重启用户级 `lsd` 后索引标识不变，`measure` 首帧 509 ms，1 MiB 打开 59 ms，正文 34 次输入到下一帧 P95 为 18 ms，10 MiB 打开 115 ms、末尾追加、保存 89 ms 并回读成功。三份关联偏好和抽查的九类默认打开方式一致。上述为独立 QA 构建单次实测，未重启整机。
- `windows` 从后台标签菜单移出带未保存修改的 TXT，验证选区、源码模式、撤销、路径去重、两窗口分别保存和重启恢复。Ego Browser 补测标签右键、拖离、Esc 取消、最近文件、文件树、快速打开与图片预览菜单。未在原生窗口间实拖。
- `clipboard` 通过 macOS 系统剪贴板复制右击的 1254 × 1254 本地 PNG 和反向选中的 16 × 12 内嵌 PNG，分别粘贴成文档附件并读回尺寸，最后一张为 PNG 二进制且无文本类型。源码与混合选区仍走文本复制。
- Android 16 ARM64 模拟器经系统文件选择器打开样稿。长按图片复制与预览页复制均展示系统图片缩略图，剪贴板授予 `clipboard-images` URI 读取权限。长按链接和表格、返回、长按后台标签并切换通过。真机和第三方应用接收图片待验。
- `pnpm check`、非浏览器 Vitest 30 项、Rust 桌面 31 项及生产前端、macOS arm64 应用包和 Android arm64 APK 构建通过。未运行依赖本机 Chrome 的导出测试及 Playwright 套件，未验收 Windows 或 Intel Mac。

## 0.2.39 安装包

- macOS Apple Silicon 和 Intel 两份 DMG 均通过 `hdiutil verify`。只读挂载后与对应更新归档逐文件比对一致，应用标识为 `io.inkletter.markdown`，版本为 `0.2.39`，分别为 arm64 和 x86_64 单架构。两种分发方式均通过严格临时签名验证，未公证。
- Windows x64 NSIS 安装包通过 `7z` 完整性检查，解出主程序核对 x64 架构、版本号和 NSIS 标记。未进行 Windows 安装实测。
- Android ARM64 APK 的 `versionCode` 为 2039，包名及签名证书 SHA-256 与 0.2.38 一致，通过 16 KiB 对齐与 v2/v3 签名校验。
- 三个桌面更新包与 Gitee `latest.json` 签名均通过应用配置公钥验证，签名绑定版本 `0.2.39`。本地两套 `SHA256SUMS` 及清单中的下载地址、签名和 Gitee APK 大小、摘要均已核对。

## 实时预览与源码展开

- macOS 原生 Tauri 测试窗口打开含引用、相对链接、本地图片、Mermaid 和公式的 Markdown。默认显示渲染结果，逐项点击可展开源码，移到下一项时收起，展开链接后可以打开磁盘上的相对文档。
- Chromium 和 WebKit 各通过 68 项测试。编辑器回归覆盖文首图表和块公式、跨行链接、单元格内编辑和打开链接、右键选中链接原文，以及触屏下编辑图片、打开链接和编辑保存图表。
- Android 16 ARM64 模拟器安装调试 APK，通过系统文件选择器打开工作区。实测轻点图片、图表、公式和链接可展开源码，软键盘弹出后可修改图片说明和公式。保存后读回的文件保留 CRLF。展开链接后的 `↗` 触控区为 44 × 44 CSS px，点按可打开相对文档并跳到目标标题。

## 0.2.38 安装包

- 本版将桌面端全部模态对话框（关于墨笺、软件更新、快捷键设置、快速打开、关闭/放弃确认、版本历史与批量审阅等）改为在当前文档窗口内直接以 `<dialog>` / 模态层瞬开（`< 2ms`），不再触发同步 `window.open` 新建 `WKWebView` / `WebView2`，彻底消除点击「关于」「检查更新」等弹窗时主界面卡死 5 秒的问题；同时保留多文档独立窗口和非模态「插件市场」独立窗口，并限制长发布说明更新对话框的最大高度以保持居中比例。TypeScript 检查、Vitest 8 个文件 72 项测试、Rust 单元测试和生产前端构建均通过。
- macOS Apple Silicon 原生 QA 实机验收通过 `windows` 全窗口验收，确认全部模态弹窗不触发 `window.open` 且在毫秒内瞬开、「关于墨笺」一屏完整无溢出、长发布说明仅内容区滚动、多文档独立窗口与非模态「插件市场」独立窗口定位拖动及双文档崩溃恢复全部正常。
- macOS Apple Silicon 和 Intel 的 DMG 通过 `hdiutil verify`、只读挂载、`0.2.38` 版本、单架构二进制与严格临时签名校验；Windows x64 NSIS 安装包通过 `7z` 归档完整性检查。
- Android ARM64 正式 APK 的 `versionCode` 为 2038，通过 16 KiB `zipalign` 与 v2/v3 签名校验，发布证书 SHA-256 指纹与此前版本一致。
- 3 个桌面更新包及 Gitee `latest.json` 均通过配置公钥的 Minisign 签名校验，GitHub 与 Gitee 两套 `SHA256SUMS` 全部核对通过。Intel Mac、Windows 桌面及 Android 真机/模拟器实测待验收。

## 0.2.37 安装包

- 本版在 0.2.36 全窗口防白屏与「关于墨笺」放大（`560 × 460`）的基础上，静态清除文档编辑区各层节点（`.yy-paper`、`#write`、`.cm-editor`、`.cm-scroller`、`.cm-content`）在常态及 `:focus` / `:focus-visible` 下的系统默认蓝色焦点外框，避免空文档聚焦时出现类似单行输入框的蓝框。TypeScript 检查、Vitest 回归测试、Rust 单元测试和生产前端构建均通过。
- macOS Apple Silicon 和 Intel 的 DMG 通过 `hdiutil verify`、只读挂载、`0.2.37` 版本、单架构二进制与严格临时签名校验；Windows x64 NSIS 安装包通过 `7z` 归档完整性检查。
- Android ARM64 正式 APK 的 `versionCode` 为 2037，通过 16 KiB `zipalign` 与 v2/v3 签名校验，发布证书 SHA-256 指纹与此前版本一致。
- 3 个桌面更新包及 Gitee `latest.json` 均通过配置公钥的 Minisign 签名校验，GitHub 与 Gitee 两套 `SHA256SUMS` 全部核对通过。Intel Mac、Windows 桌面及 Android 真机/模拟器实测待验收。

## 0.2.36 安装包

- 本版修复桌面端主窗口与新建文档窗口启动白屏（默认隐藏待首帧就绪再展示，macOS 慢启动场景提供原生明暗匹配加载占位层）、修复 macOS 模态子窗提前弹出空白「墨笺」窗体的问题、优化全部原生子窗首帧绘制同步，并将「关于墨笺」窗口放大至 `560 × 460`。TypeScript 检查、Vitest 8 个文件 72 项测试、Rust 单元测试和生产前端构建均通过。
- macOS Apple Silicon 原生 QA 实机验收通过 `titlebar`（液态玻璃标题栏、红绿灯对齐、底色不透明、缩放同步）及 `windows` 全窗口验收（主窗口、第二文档窗口、插件窗口定位与独立拖动、确认/二次确认弹窗、软件更新紧凑与展开、`560 × 428` 无溢出「关于墨笺」窗口及双文档崩溃恢复）；日志确认所有子窗均在 `DidFirstMeaningfulPaint` 与 `Unhiding layer tree` 之后才变为可见。
- macOS Apple Silicon 和 Intel 的 DMG 通过 `hdiutil verify`、只读挂载、`0.2.36` 版本、单架构二进制与严格临时签名校验；Windows x64 NSIS 安装包通过 `7z` 归档完整性检查。
- Android ARM64 正式 APK 的 `versionCode` 为 2036，通过 16 KiB `zipalign` 与 v2/v3 签名校验，发布证书 SHA-256 指纹与此前版本一致。
- 3 个桌面更新包及 Gitee `latest.json` 均通过配置公钥的 Minisign 签名校验，GitHub 与 Gitee 两套 `SHA256SUMS` 全部核对通过。Intel Mac、Windows 桌面及 Android 真机/模拟器实测待验收。

## 0.2.35 安装包

- 本版新增桌面顶栏「帮助 → 关于」、macOS 原生菜单及移动端「关于」页，优化 macOS/Windows 主窗口初始底色、原生子窗挂载就绪后再显示（`desktop_panel_show`）及 Android 深色启动底色，并自本版起停止构建和发布 Linux 安装包。TypeScript 检查、Vitest 8 个文件 72 项测试、Rust 单元测试和生产前端构建均通过。
- macOS Apple Silicon 和 Intel 的 DMG 通过 `hdiutil verify`、只读挂载、`0.2.35` 版本、单架构二进制与严格临时签名校验；Windows x64 NSIS 安装包通过 `7z` 归档完整性检查。
- Android ARM64 正式 APK 的 `versionCode` 为 2035，通过 16 KiB `zipalign` 与 v2/v3 签名校验，发布证书 SHA-256 指纹与此前版本一致。
- 3 个桌面更新包及 Gitee `latest.json` 均通过配置公钥的 Minisign 签名校验，GitHub 与 Gitee 两套 `SHA256SUMS` 全部核对通过。macOS 原生界面、Intel Mac、Windows 桌面及 Android 真机/模拟器实测待验收。

## 0.2.34 安装包

- 本版覆盖 Markdown 安全 HTML 块/行内实时预览与导出渲染、桌面端冷启动直开文件后端预读与并行启动，以及 Android 端 `ACTION_VIEW` 外部直开文档与净化器预热。TypeScript 检查、Vitest 单元与桌面/移动端直开用例、Rust 32 项测试、生产前端构建及 Chromium 浏览器回归均通过。
- macOS Apple Silicon 和 Intel 的 DMG 均通过 `hdiutil verify`、只读挂载、`0.2.34` 版本、单架构二进制与严格临时签名校验；Windows x64 NSIS 安装包通过 `7z` 归档完整性检查。
- Linux ARM64 与 x64 的 DEB 通过元数据校验；ARM64 AppImage 通过运行时 `--appimage-extract` 解包，x64 AppImage 校验 ELF/Squashfs 偏移并用 `unsquashfs` 解包，两者均确认 `AppRun`、`usr/bin/inkletter` 与 `APP` 更新标记。
- Android ARM64 正式 APK 的 `versionCode` 为 2034，通过 16 KiB `zipalign` 与 v2/v3 签名校验，发布证书 SHA-256 指纹与 0.2.33 一致。
- 5 个桌面更新包及 Gitee `latest.json` 均通过配置公钥的 Minisign 签名校验，GitHub 与 Gitee 两套 `SHA256SUMS` 全部核对通过。macOS 原生 Finder 双击、Intel Mac、Windows 桌面、Linux X11 窗口及 Android 真机/模拟器实测待验收。

## 0.2.33 安装包

- macOS Apple Silicon 和 Intel 的 DMG 均可挂载，包内版本、架构和临时签名通过校验。Windows x64 的 NSIS 归档与更新签名通过校验，Windows 原生界面待验收。
- Linux ARM64 与 x64 的 DEB 均在对应架构的 X11 容器通过打开、编辑、保存和 BOM 核对。两个 AppImage 均通过运行时自带的 `--appimage-extract` 解包，x64 解包运行时使用 QEMU。解包后的两套应用通过同样的文档操作。
- Android ARM64 正式 APK 的 `versionCode` 为 2033，发布证书与 0.2.32 一致。APK ZIP 和 ELF 段的 16 KiB 对齐均通过。Android 16 模拟器从正式版 0.2.32 覆盖升级后成功启动。

## 标签页、另存和文档历史

- WebKit 回归通过 68 项，包括跨文档标题跳转后返回原稿、独立撤销、相对链接改写和恢复历史前保存当前稿。Rust 测试覆盖混合换行的检索行号、检索覆盖提示、历史版本去重和过期清理。
- macOS 真实 Tauri 窗口通过多标签切换、保存会话、独立窗口保存和草稿恢复。原生写盘后可从历史读出上一个版本。
- Android ARM64 调试 APK 在模拟器里通过系统文件夹授权、跨文档标题跳转、独立撤销、写盘、历史差异恢复和强制重启恢复两个草稿。通过系统另存面板把文档保存到另一目录，副本包含嵌入图片且能正常显示。
- Linux ARM64 容器通过 35 项原生测试。在 X11 和 WebKitGTK 下也通过了多标签切换、保存会话、双窗口独立保存和崩溃草稿恢复。Windows x64 通过 Rust 交叉编译检查，原生图形界面待验收。

## 桌面表格与快捷键

- Chromium 和 WebKit 通过插入表格、单元格导航、末格续行、右键插列删列、移动行列、删除行和整表、复制整表 Markdown 及源码排版验证。切到源码后可撤销，原有对齐标记、转义竖线、超出表头宽度的单元格内容和混合换行保留。
- 验证了组合输入事件不会触发行操作，只读模式可复制整表，Windows 和 Linux 的默认键位通过匹配测试。Windows 和 Linux 原生窗口未实测。
- macOS 原生窗口用 Computer Use 验证了在新建文档按 `⌘⌥T` 直接渲染表格并进入首格。点击 `⋯` 选中整表并仅显示一级菜单，方向键展开「表格」后可插列并撤销。点击表格下方的空白进入正文空行，可继续输入。鼠标悬停展开、移入子菜单和靠右翻转通过浏览器回归。
- Android 移动布局在 Chromium 和 WebKit 的触屏回归中验证了滑动取消长按、长按打开表格操作、插列保存、撤销及整表选区。本次长按交互的 Android 实机验证待完成。

## 文件树、右键与实时媒体编辑

- Chromium 和 WebKit 核对了长文件名换行、悬停显示操作及宽度变化，键盘和鼠标可打开右键菜单。文件树与快速打开均可预览图片，图片读取失败时会显示提示。
- 实时模式验证了链接跳转、图片与链接原文、Mermaid 展开编辑、实时重绘与撤销。编辑器右键的 HTML 复制、剪切和纯文本粘贴通过。AI 对话右键重命名和 MCP 工具右键进入参数审阅通过，MCP 调用仍需要确认参数。
- macOS 原生窗口打开了工作区 PNG，核对原生关闭入口及 `Esc`。README 的两张图来自 macOS 测试窗口。
- Android 模拟器通过系统文件选择器授权测试目录，打开其中的 PNG 和 Markdown，正文中的相对图片显示正常。轻点 Mermaid 后用键盘修改连线，预览出现新节点，保存后从原路径读回了修改和原有图片链接。短视口的布局另有触屏浏览器回归。

## 0.2.27 墨笺与更新迁移

- 旧仓库的 GitHub 和 Gitee 更新入口均停在 0.2.26。逐个解包核对了 0.2.26 和 0.2.27 的 Mac 应用、Windows 安装器、Linux DEB 与 AppImage、Android APK，确认包内更新地址指向两个墨笺仓库。0.2.26 最早发布的 Linux 包已被替换，已经安装该批次的用户需重新下载。 [旧 GitHub 发布](https://github.com/Lw5959/yeyu/releases/tag/v0.2.26) · [旧 Gitee 发布](https://gitee.com/Lw5959/yeyu/releases/tag/v0.2.26)
- 0.2.27 的 5 个桌面更新签名通过校验，Android APK 的签名证书与 0.2.26 一致，macOS 两种架构的包内显示名为「墨笺」。Linux x64 和 ARM64 的容器原生窗口打开文件、编辑、保存及 BOM 校验通过。 [GitHub 发布](https://github.com/Lw5959/inkletter-markdown/releases/tag/v0.2.27) · [Gitee 发布](https://gitee.com/Lw5959/inkletter-markdown/releases/tag/v0.2.27)
- Android 模拟器用 0.2.26 的「自动」更新源发现 0.2.27，完成应用内下载与校验、系统安装授权和覆盖安装，随后启动 0.2.27。
- 59 项 WebKit 测试、25 项 Rust 测试通过。Chromium 专项验证 390 px 手机单列、820 px 平板双列，以及搜索数量、安装和原更新窗口操作。
- macOS 原生插件市场专项验收通过。首次打开连接新公网目录，在线安装、关键词筛选、内置插件安装、更新时保留启用状态、摘要不符时保留已安装版本和恢复官方源均已验证。10 个公开插件包逐一比对 SHA-256。独立的全量 QA 在等待 MCP 修改建议时超时。 [市场网页](https://lw5959.github.io/inkletter-plugin-market/) · [市场源码](https://github.com/Lw5959/inkletter-plugin-market)

## 验收方法

- macOS 使用实际 Tauri/WKWebView 窗口。QA 构建使用独立应用标识和临时工作区，生产安装包不包含 QA 驱动。
- PDF/PNG 使用实际 Chromium 打印与截图能力，DOCX 往返使用 Pandoc 3.14。
- AI 流式测试使用本机 llama.cpp b12671 和 Qwen2.5-0.5B-Instruct Q4_K_M。通过模型配置页接通 Chat Completions、Anthropic Messages 和 Responses。保存改写提示词后，模型将选区中的 `wordy` 改为 `verbose`。验收覆盖差异应用、撤销及恢复默认提示词。
- MCP 使用官方 TypeScript SDK 作为外部 stdio 客户端，发现并调用搜索、读取、选区与建议。页屿还连接了独立 SDK 实现的 Streamable HTTP 端点并调用三类能力。
- 自动化验收在临时工作区模拟磁盘外部更新和异常退出。原始文件带 BOM、混合行尾、中文、Emoji、相对图片和未识别标记。
- 通过原生插件管理流程安装和启用示例 Wasm 模块，运行中替换版本，处理选区并审阅、应用与撤销，随后停用和卸载。
- macOS 原生窗体验证插件市场的离线浏览、搜索和三款内置插件安装，并通过任务清单验证选区、差异、应用与撤销。用实际构建脚本生成目录并通过回环 HTTP 提供。首份更新包的字节与摘要不一致时原版本继续可用，重试更新成功并沿用启用状态。市场源保存和切回内置目录均通过。
- 公网市场通过 GitHub Pages 发布。匿名请求目录和三个插件包均返回 HTTP 200，并通过 SHA-256 和包身份核对。macOS 0.2.1 原生 QA 首次打开即连接官方目录，完成下载和安装。在线目录请求挂起时仍可切换内置插件并完成安装。断网 Linux 桌面也通过主动切换与自动显示内置插件的安装测试，两次均保留官方源设置。[公网市场页面](https://lw5959.github.io/yeyu-plugin-market/) · [开源市场仓库](https://github.com/Lw5959/yeyu-plugin-market)
- macOS 的标题栏为 44 pt。在毛玻璃和液态玻璃下，关闭、最小化和缩放按钮的中心均距窗口顶部 22 pt。
- AI 输入框在 Chromium 中通过单行起步、多行展开、清空收回以及发送按钮状态验证。上下文选择和写作操作保留键盘导航。
- 查找、快速打开、下拉、状态及实时列表使用 SVG。浏览器检查验证了 SVG 节点、主题色和原有交互。
- Chromium 和 WebKit 验证了编辑区与软件更新窗共用 8 px 滚动条、4 px 可见滑块和透明轨道，明暗主题下均可用滚轮滚动。Chromium 另验证悬停加深和拖动滚动。
- 软件更新窗回归覆盖 460 × 380 CSS px 下的长发布说明。自动检查选项单行显示，内容区滚动时关闭和安装按钮留在底部。macOS 原生子窗口也通过这些检查，滚动条宽度与正文一致。

## 侧栏与 AI 写作回归

- Chromium 和 WebKit 验证了两侧分隔线拖动、键盘微调、AI 与 MCP 切换，以及窄窗口的正文空间。流式和历史 Markdown 都按列表结构排版，代码块内的空行保留。
- Android 模型配置用 Chromium 和 WebKit 验证了 1280 × 854 横屏、820 × 1100 竖屏、540 px 分屏、390 px 手机和 320 px 可用高度。切换尺寸保留已输入的配置，表单可滚动，保存入口可达。默认提示词在平板上也使用双栏。
- 供应商列表与模型规格测试覆盖去重、筛选、重取规格和保留手填值。macOS 原生窗口使用本地流式服务核对 Chat Completions、Anthropic Messages 和 Responses 的思考字段及正文，并重新启动检验逐模型强度保存。
- 测试检查了智能体工具条目在最终回复之前出现，重载历史后顺序一致。越界工具返回错误，拒绝或取消会结束当前运行。替换混合行尾文档中的指定行时，建议末尾的换行与原文行尾合并。
- macOS 原生窗口用 OpenCode Go 的 DeepSeek V4.1 Flash 运行 `/skill document-review`。智能体执行 3 轮，经 2 次批准，读取样稿并提交单行改稿。应用后只改动了验收样稿的状态行。
- 同一原生验收通过 `/compact` 将 2 条旧消息的 925 字符缩成 335 字符。会话中展开的摘要与本地记录一致，下一轮正确回答了摘要保留的验收码。浏览器测试另覆盖了摘要未缩短时保留原记录，以及 Android 写作技能导入和重启恢复。
- DeepSeek V4.1 Flash 从本机文本附件读出了验收码。连续两轮的供应商缓存读数为 0/4,690、4,608/4,725 Token。智能体三轮的读数为 0/1,156、1,152/1,311、1,280/1,501 Token。模型从独立 PNG 样稿读出了图片内的四位数字，侧栏显示实际输入统计。浏览器另验证文本模型拦截贴图、切换模型后可发送和移除图片，以及上下文剩余容量展示。
- macOS 密钥验收用回环 Responses 服务校验请求鉴权。加密记录和设置文件均未出现测试密钥明文，重启后再次鉴权通过。旧钥匙串迁移入口单独触发系统访问。
- macOS 全量原生用例完成 AI 检查后，在等待外部 MCP 建议时超时。AI 的真实模型和配置重启另行验收。

## 正文与窗口回归

- Chromium 和 WebKit 覆盖「正文宽度」四档、窄窗口收缩，以及源码真实空行与实时标题首行的区别。标题标记的光标节点曾让一级标题上方多出约 27 px 空行，修正后标题与光标节点共用一行。
- 桌面「文件 → 最近打开」的浏览器回归覆盖了现有记录加载、系统文件入口写入、重启后重开、按目录区分同名文件、键盘导航和移出失效记录。
- 在实时目录、Setext 标题和围栏代码块上复查了同类留白。目录只保留主题边距，独立语法行收起后高度为零，光标进入语法行时可继续编辑。另检查了列表、待办、引用、图片、分隔线、公式、表格和 YAML 预览。
- macOS 用 Launch Services 从文件冷启动及向已就绪的空白窗口发出打开事件。两种流程均以主窗口载入第一份文件，重复打开原路径沿用原窗口，第二份文档另开窗口。
- macOS 原生标题栏验收同时检查中间帧和终点。正文在中间宽度已经重新换行，状态栏随视口移动，正文只有一个纵向滚动容器。全窗截图保留原生按钮、标题栏和状态栏，并核对放大过程中的正文右缘。实际样稿由 1200 × 800 放大到 1920 × 1050，再恢复原尺寸。
- macOS 横向缩放复测中，AppKit 窗口依次改为 1000、1120、960 和 1200 pt。WebView 尺寸随原生窗口更新，网页正文宽度和状态栏位置在接下来的绘制帧对齐。窗口底色在各采样点均为不透明，玻璃标题栏仍在。鼠标拖拽过程中的合成帧待手动复验。
- 更新开关用受控发布响应验证。关闭时跳过启动检查，开启后发现新版只显示安装入口，安装需要单独确认。

## 主题视觉回归

| 样本 | 核对结果 | 已知差异 |
|---|---|---|
| 默认 | 白底黑字，系统深色可覆盖整窗 | 界面布局及编辑标记使用页屿自己的样式 |
| Themeable Light 1.1.0 | 导入样式、标题、表格与 InterVariable 字体 | 部分规则依赖 Typora 专有文档结构 |
| Themeable Dark 1.1.0 | 深色文档、窗体与 AI 区域，InterVariable 字体可用，任务勾号对齐 | 已完成任务的实时编辑文字使用正文样式 |
| Dracula | 深色文档、侧栏和原生窗体 | 代码字体未在本轮样本中确认实际使用 |
| 相对资源夹具 | 子目录背景图片保持原路径，`base.user.css` 和同主题覆盖按顺序生效 | 夹具刻意使用角标背景图验证导出 |

[Themeable 源码](https://github.com/jhildenbiddle/typora-themeable) · [Dracula 源码](https://github.com/dracula/typora)

在本机 Typora 1.8.10 的主题目录，用固定样稿验证六套随附主题和两套已安装主题。Chromium 和 WebKit 都加载了八套 CSS 及其引用资源。实时视图与 HTML 导出中的同一条链接颜色、代码块底色均一致。Whitey 的正文容器占满编辑区可用宽度。Night 和 Vue Dark 会同时切换标题栏、侧栏和状态栏的明暗。

macOS 原生窗口在首次导入前从顶栏菜单发现八套本机主题。点击 Night 即应用并显示选中态，批量导入和重复导入沿用每套主题的 ID。八套主题均逐套切换并核对样稿正文，Night 和 Vue Dark 同时切换了原生窗口的明暗。带自定义 CSS、相对背景图和覆盖样式的样稿通过 HTML、PDF、PNG 和 DOCX 导出。

| 本机主题 | 核对的字体或样式 |
|---|---|
| GitHub、Gothic、Newsprint | Open Sans、TeX Gyre Adventor、PT Serif 的正文与粗体随主题加载。Gothic 的一个 Didact Gothic 备用字形范围在 macOS 原生窗口报字体加载错误 |
| Night、Vue Dark | 整窗暗色和主题任务框。Vue Dark 加载 Source Sans Pro 和 Roboto Mono |
| Pixyll、Vue | Pixyll 加载 Merriweather 和 Lato，Vue 加载 Source Sans Pro 和 Roboto Mono |
| Whitey | 正常正文宽度、标题分隔线及任务框。样本 CSS 依赖系统中的 Vollkorn 字体，未安装时由浏览器回退 |

Chromium 和 WebKit 用相同的样稿复查了本机八套主题和四套内置主题。实时标题的边框和内边距随标题行排版，Whitey 保留居中短线。水平线、引用、YAML、目录、表格和代码块沿用导出的语义标签与区块留白。点击引用可以编辑原文，切换源码后保留 CRLF 和 Markdown 标记。较大的区块和光标所在的区块会展开为可编辑行。针对旧版 CodeMirror 源码界面编写的选择器仍有兼容差异。测试使用本机 CSS 和字体，安装包只包含页屿自带主题。

### 整窗配色

Chromium 和 WebKit 通过青瓷、松夜的全窗回归。核对了文件树、跨文件检索、标题栏的半透明材质叠色、状态栏、AI 对话、模型设置、默认提示词、MCP 表单、快速打开、插件、快捷键和应用内输入弹窗。低对比度的导入主题使用其侧栏颜色，应用控件的文字和强调色经过对比度调整。切回默认后，浅色正文和侧栏恢复纯白。

macOS 原生窗口也核对了青瓷和松夜的标题栏、左右侧栏、状态栏及模型配置背景，并确认原生窗口明暗同步。

### 悬停、按下和选中

Chromium 和 WebKit 验证了默认浅色和深色、白纸、青瓷、石墨、松夜、本机八套 Typora 主题和一个相对资源夹具。每套测量恢复与放弃草稿、标题栏、文件树、状态栏、一级与二级菜单、AI 和 MCP 中的 14 个控件。普通或选中、悬停和按下时的文字或图标与背景对比度均达到 4.5:1，悬停和按下各有可见反馈。

窄窗口中用鼠标从一级菜单移入二级菜单，独立滚动并选择末尾导出选项。核对标题栏缩放时的左侧展开，以及键盘方向键和 Esc 的逐级导航。macOS 原生窗口验证了导出菜单侧展和强制退出后的草稿恢复，并确认恢复弹窗先聚焦「恢复草稿」。

### Typora 设置迁移

macOS 原生窗口读取本机 Typora 配置，预览并成功应用 Vue 主题、大纲侧栏和查找偏好。自动化用例覆盖 JSONC 注释、上传地址、macOS 菜单快捷键、键位互换和保留冲突键位。

本机测试服务核对了 PicGo 上传请求中的图片绝对路径和返回的 URL。真实图床账号联调待验收。[Typora 快捷键格式](https://support.typora.io/Shortcut-Keys/) · [PicGo 上传协议](https://docs.picgo.app/gui/guide/advance)

## 性能首轮

Apple M1 Pro，32 GB 内存，macOS 27.2.1。本地 APFS 外置 SSD 上运行发布配置，测试程序生成 1 MiB 和 10 MiB 固定文件，包含中英文、标题、表格、行内格式和混合换行。

| 指标 | 目标 | 首轮实测 |
|---|---:|---:|
| 进程启动到首个界面帧 | ≤ 2,000 ms | 615 ms |
| 读取 1 MiB 到编辑区新增帧 | ≤ 1,000 ms | 64 ms |
| 1 MiB 文档输入到下一帧 P95 | ≤ 32 ms | 19.0 ms，34 次 |
| 10 MiB 打开 | 可编辑 | 115 ms |
| 10 MiB 保存 | 可保存 | 107 ms |
| 编辑区首屏 DOM 行数（10 MiB） | 保持视窗级挂载 | 34 |
| 进程 RSS（启动 / 10 MiB 往返后） | 观察 | 113 / 200 MiB |

启动数据是一次新的进程启动，系统页面缓存未清空。输入以 Cocoa 文本输入回调和紧接的浏览器帧计时，包括 IPC 和下一帧等待。RSS 仅统计页屿主进程，WebKit 媒体/渲染进程另由系统管理。10 MiB 滚动到底，追加“十兆末尾”后保存并回读成功。

## 发布配置复测

在同一台 Apple M1 Pro 上用发布配置重复三次，构建源为 `3726ac6`。各次使用相同的 1 MiB 和 10 MiB 文档。每次输入 P95 取 34 次 Cocoa 输入样本。

| 指标 | 三次实测 |
|---|---:|
| 新进程启动到首帧 | 641–813 ms |
| 1 MiB 打开到首帧 | 69–71 ms |
| 1 MiB 输入到下一帧 P95 | 9–15 ms |
| 10 MiB 打开 / 末尾编辑后保存 | 113–125 ms / 114–116 ms |
| 10 MiB 首屏 DOM 行数 | 28 |
| 页屿主进程 RSS（启动 / 10 MiB 往返后） | 113–114 MiB / 202–204 MiB |

## 导出响应

Chrome 158 使用 `node tests/export-browser.mjs` 的固定样本，比较导出 Markdown 渲染前后的界面响应。PDF、PNG 和 HTML 共用这一阶段。窗口生成图表 SVG，Worker 完成净化。下表的耗时包含生成 HTML，PDF 和 PNG 的排版与写盘另计。

| 样本与指标 | 原实现 | Worker 实现 |
|---|---:|---:|
| 1 MiB 连续 5 次渲染，界面线程 ≥ 50 ms 的长任务 | 10 次，最长 254 ms | 0 次 |
| 1 MiB 热渲染耗时中位数 | 328 ms | 376 ms |
| 同一张本地图片在文档引用 8 次 | 读取 8 次，最长任务 136 ms | 读取 1 次，0 个长任务 |

比较 Worker 改动前后，两组基准样本的 HTML 逐字节一致。macOS 通过相对图片、主题 CSS、MathML 和 Mermaid 的 HTML、A4 PDF、PNG 导出检查。

带样式的导出按比例将普通插图限制在正文宽度和 20 rem 高度内。验收样稿中 1254 × 1254 的方图，从占用 692 × 692 px 缩到 320 × 320 px。横向长图仍可使用正文宽度，小图保留原尺寸。Chrome 用相同样稿生成并核对 PNG 和 PDF。

两节点 Mermaid 流程图在 692 px 的正文中按原始 256 px 居中显示。Chrome 与 WebKit 核对实时节点居中，Chrome 核对浅色、深色、窄幅和打印布局。分支样稿核对菱形位置、文字与入边对齐，以及虚线和粗实线的区别，并生成 PNG 与 PDF。

## 平台验收范围

### 0.2.25

- Chromium 和 WebKit 各通过 59 项，Rust 通过 25 项。Linux x64 和 ARM64 的 DEB 在 X11 窗口通过打开、编辑、保存和 BOM 校验。
- 两个 macOS 安装映像及应用签名通过校验。Windows NSIS 通过归档完整性测试。Android ARM64 使用 `versionCode` 2025，签名证书与 0.2.24 一致。
- 六个目标平台的安装包构建源为 `f2bafa0`。五个桌面更新包的签名通过校验。GitHub 的 17 项、Gitee 的 18 项附件均可匿名下载并匹配 SHA-256。两边的应用内更新入口均返回 0.2.25。 [GitHub 发布](https://github.com/Lw5959/yeyu/releases/tag/v0.2.25) · [Gitee 发布](https://gitee.com/Lw5959/yeyu/releases/tag/v0.2.25)

### 0.2.24

- Chromium、WebKit 各通过 57 项，Rust 通过 25 项。macOS 原生全量复测通过。放大和还原各记录到 7 个中间视口宽度。Finder 冷启动和已有空白主窗口时打开文件均通过，写作密钥重启后仍可鉴权。
- Linux x64 和 ARM64 分别用 DEB 安装、用 AppImage 提取运行，在实际 X11 窗口通过打开、编辑、保存和 BOM 保留验证。
- 两个 macOS DMG、应用架构及临时签名通过校验。Windows x64 NSIS 通过安装档案完整性检查。Android ARM64 `versionCode` 为 `2024`，APK 的 v2/v3 签名通过，签名证书与 0.2.23 一致。Intel Mac、Windows 桌面和 Android 真机未进行安装回归。
- 安装包构建源为 `3e0d1ae`。五种桌面更新包通过 Minisign 校验。GitHub 的 17 项附件均可匿名下载并匹配本次 SHA-256，最新更新入口返回 0.2.24。 [GitHub 发布](https://github.com/Lw5959/yeyu/releases/tag/v0.2.24)

### 0.2.23

- macOS Apple Silicon 原生验收中，未保存确认类窗口的内容区高 152 CSS 像素。软件更新在无更新时高 218 CSS 像素，长发布说明展开至 440 CSS 像素，切回无更新状态后收起。点击关闭后核对原生窗口已销毁，文档可操作。
- Linux ARM64 在 X11 环境通过同一组窗口验收。实测确认、无更新和长发布说明的内容区高度分别为 152、250 和 472 CSS 像素。Linux ARM64 与 x64 的 DEB 和 AppImage 均通过文档打开、编辑、保存和 BOM 检查。
- Rust 22 项、WebKit 49 项、Chromium 4 项针对性测试通过。六种目标架构的发布构建记录均为零警告。macOS Intel、Windows x64 及 Android ARM64 完成打包和校验，设备实测待做。
- 安装包构建源为 `84fb49c`。Gitee 的 18 项发布附件已匿名下载并逐字节核对。 [GitHub 发布](https://github.com/Lw5959/yeyu/releases/tag/v0.2.23) · [Gitee 发布](https://gitee.com/Lw5959/yeyu/releases/tag/v0.2.23)

### 0.2.22

- macOS Apple Silicon 原生窗口从屏幕边缘打开插件中心，窗口外框与预期位置的横纵偏差均为 0。移开文档窗口 128 像素时，插件窗口保持原位，页面占满自己的视口。确认、更新、多文件保存和逐窗恢复也通过。
- Linux ARM64 的原生窗口通过插件中心、确认和更新开窗。Linux ARM64 与 x64 的 DEB 和 AppImage 在 X11 环境完成文档打开、编辑、保存和 BOM 检查。
- Chat Completions、Anthropic Messages 和 Responses 在 macOS 原生界面用本地流式服务走通。Rust 检查 OpenCode Go 新旧地址的会话请求头，WebKit 和 Chromium 检查重试、压缩和智能体多轮的会话标识。已读取 Go 公共模型目录，付费账号的模型推理待验收。
- Rust 22 项、WebKit 49 项和 Chromium 4 项针对性测试通过。六种目标架构的发布构建记录均为零警告。macOS Intel、Windows x64 和 Android ARM64 完成打包与校验，设备实测待做。
- 扩展验收运行到插件表格排版时，等待预期源码对齐结果超时。上面的窗口验收及三种流式协议检查已单独确认。
- 安装包构建源为 `7ed4502`。 [GitHub 发布](https://github.com/Lw5959/yeyu/releases/tag/v0.2.22) · [Gitee 发布](https://gitee.com/Lw5959/yeyu/releases/tag/v0.2.22)

### 0.2.21

- macOS Apple Silicon 用真实 Finder 打开 Markdown 和 TXT。Launch Services 将页屿列为 TXT 的可用打开方式。两份文档分别编辑保存，重复打开聚焦已有窗口。强制结束后，两份草稿和源码模式分别恢复。
- macOS 原生测试核对标题栏双击放大和还原，网页视口从 1200 × 800 变为 1728 × 1084 后恢复原尺寸。插件中心、软件更新和确认框均创建独立窗口。取消二次确认保留草稿，确认放弃后重载。
- Linux ARM64 容器中的原生窗口通过多文件、独立工具窗口、保存和草稿恢复。Linux ARM64 和 x64 的 DEB 与 AppImage 在隔离的 X11 会话通过打开、编辑、保存和 BOM 核对。
- macOS Intel DMG、Windows x64 安装器和 Android ARM64 APK 完成构建及签名核对。Windows 安装器完成归档测试，Android 与 0.2.20 使用同一签名证书。三个目标的设备实测未执行。
- OpenCode 1.19.6 使用插件生成的配置连接。OpenCode 2.4.2 通过运行时注册后显示已连接，配置文件的自动发现未通过。原生 QA 覆盖插件离线安装、搜索、读文档、读选区、提交建议、审阅和保存。 [OpenCode 接入说明](../examples/plugins/opencode.md)
- Rust 21 项、WebKit 49 项、Chromium 4 项针对性测试通过。六种目标架构的发布构建记录均为零警告。构建源为 `e20e512`。Gitee 发行版在 0.2.25 发布时下架。 [GitHub 发布](https://github.com/Lw5959/yeyu/releases/tag/v0.2.21)

### 0.2.10

Android 的首页、编辑器及工具页通过滑动和淡入切换。预测返回接入 AndroidX 的开始、进度、取消及提交回调，手势进度驱动当前页的合成动画。结束手势时按页面栈返回，首页交由系统处理。应用动画开关和系统减少动态效果均参与判断。

TypeScript 检查、生产前端构建、WebKit 37 项测试及 Chromium 4 项 Android 用例通过。浏览器模拟原生进度，核对左右边缘位移、嵌套页预览、取消复位、重复提交、首页交还系统、未保存稿保护和动效偏好切换。

本地构建源为 `941913b`。Android ARM64 APK 的预测返回标志、v2/v3 签名、0.2.10 和 `versionCode` 2010 均核对通过。已覆盖安装到连接的 Android 设备，读回版本和 APK 校验值一致。实际系统手势由用户在设备上验收。

### 0.2.9

Android 冷启动留在首页。文件入口保持单列，最近打开常驻首页，选择文件后按访问顺序更新。验证了重启、重开、权限失效后移出记录，以及切换前保留未保存编辑。

插件管理采用独立页面。在线市场、内置插件和已安装插件共用一排切换。窄屏为单列，横屏空间充足时插件列表显示两列。Android 的文档操作、主题、AI、MCP、导出、更新和审阅也从独立页面进入。系统返回和页面返回均可退出，编辑器保留当前正文。横屏滚动时，页面标题始终位于列表的滚动范围外。

TypeScript 检查、生产前端构建、WebKit 36 项测试及 Chromium 3 项 Android 用例通过。界面测试覆盖 280、320、393、820 CSS px，大字号、横屏安全区、首页单列与空状态，并模拟系统文件授权及内置插件安装。生产前端另通过批量审阅页的返回取消、勾选确认、BOM 和带版本的写入检查。

Android ARM64 安装包由 `c6e0fbe` 本地构建，版本为 0.2.9，`versionCode` 为 2009。APK 的 v2/v3 签名通过，证书与 0.2.8 一致，校验文件位于 `release/0.2.9/`。0.2.9 的界面操作使用浏览器验收。

### 0.2.7

Android 浏览器回归使用 280、320、393 和 820 CSS px 四种宽度，模拟 2 到 3.5 的设备像素比、大字号以及横屏两侧安全区。Chromium 和 WebKit 均通过长文件名、宽表格、查找替换、顶部及底部按钮的几何与交互检查。280 px 样本中，修复前被撑到约 2520 px 的工具栏恢复到 280 px。窄屏下工具栏可换行，按钮保留 44 × 44 px 触控区域，长表格在自身区域滚动。此版本的手机端验收使用上述浏览器环境。

发布源为 `eb849bd`。TypeScript 检查、生产前端构建及 35 项 WebKit 测试通过。八个安装包随签名、更新清单和校验文件一起发布，17 个资产的 SHA-256 与 GitHub 记录一致。已经从公开地址读回 `latest.json` 和 `SHA256SUMS`，更新清单包含五个桌面架构项。[页屿 0.2.7](https://github.com/Lw5959/yeyu/releases/tag/v0.2.7)

| 安装包 | 验收 |
|---|---|
| macOS Apple Silicon / Intel | 两份独立 DMG 的应用名称、0.2.7 版本、单一架构及签名通过。应用签名为临时签名，DMG 待公证。 |
| Windows x64 | NSIS 安装档案和更新签名通过，内含 x86-64 程序。Windows 原生安装和 Authenticode 签名待验。 |
| Linux ARM64 / x64 | DEB 和 AppImage 均在相应架构的断网容器通过打开、编辑、保存及 BOM 检查。x64 AppImage 从仿真校验副本提取应用载荷。 |
| Android ARM64 | APK 的版本为 0.2.7，`versionCode` 为 2007，v2/v3 签名通过，证书与 0.2.6 一致。 |

### 0.2.6

本地安装包和 SHA-256 校验文件位于 `release/0.2.6/`，构建源为 `70abfd7`。从本版起，安装包在本地生成。GitHub Releases 更新入口和桌面更新签名仍可用于手动发布。

- macOS 的原生 QA 构建通过 Cocoa 中文输入、混合换行与 BOM 往返、外部改动冲突和强制退出后的草稿恢复。HTML、PDF、PNG 导出均包含样稿中的 Mermaid 流程图。实时编辑和导出也覆盖常见的旧式 `flowchart` 与 `sequence` 语法。
- macOS 原生 QA 通过三种 AI 流式接口的本地测试服务、MCP stdio 与 Streamable HTTP 调用、内置和市场插件的安装与运行。已复测此前导致退出的 Rust 插件，覆盖运行、禁用、热更新与差异撤销。
- WebKit 通过 34 项测试。另用本机八套 Typora 主题和四套内置主题复测区块排版、悬停和按下。Chromium 通过导出响应复测，Rust 通过 16 项测试。
- Android 0.2.6 在 Android SDK 37、NDK r28c 下完成 Kotlin 和 AArch64 Rust 发布构建。签名 APK 安装到 ARM64 小米手机，冷启动直接打开文件选择器，打开含中文、BOM 和混合换行的样稿。系统键盘弹出时，正文滚动到输入位置，底栏位于键盘上方。实机检查了浅色和深色界面。最终交付 APK 通过 v2/v3 签名验证，手机安装文件与交付包的 SHA-256 一致。Android Keystore 凭据流程及 AI、MCP 的手机端真实服务往返待验。

| 安装包 | 验收 |
|---|---|
| macOS Apple Silicon DMG | 镜像、应用签名和更新签名校验通过。镜像内应用显示名为「页屿」，只含 arm64，从挂载后的应用启动 MCP 并读取临时工作区文档。 |
| macOS Intel DMG | 独立 x86_64 镜像与签名校验通过，在 Rosetta 下从挂载后的应用启动 MCP 并读取文档。Intel 物理设备上的编辑器窗口待验。 |
| Windows x64 NSIS | 本机交叉构建、安装档案和更新签名校验通过。包内应用为 x86-64，安装脚本含目录选择页。Windows 原生安装与窗口操作待验。 |
| Linux ARM64 DEB / AppImage | 在 Debian 13 断网容器中安装 DEB、解包 AppImage。两种产物均通过真实 WebKitGTK 窗口打开、编辑、保存和 BOM 校验。AppImage 更新签名通过。 |

macOS 的应用签名为临时签名，DMG 待公证。Windows 平台的 Authenticode 签名待补。

### 0.2.4

安装包与 SHA-256 校验文件位于 `release/0.2.4/`。应用源码为 `829fb56`，macOS 独立打包配置为 `81e69ea`。两个 DMG 分别装入单一架构的应用。

| 安装包 | 验收 |
|---|---|
| macOS Apple Silicon `arm64.dmg` | 只读挂载验证映像、`arm64` 二进制和临时签名。Apple M1 Pro 的原生 QA 窗口通过动效开关、模型切换、Cocoa 中文组合输入、文档往返、导出和草稿恢复 |
| macOS Intel `x64.dmg` | 只读挂载验证映像、`x86_64` 二进制和临时签名，在 Rosetta 下通过命令行启动检查。Intel 设备的桌面验收待完成 |
| Windows x64 NSIS | 交叉构建与安装档案校验通过。Windows 桌面验收待完成 |
| Linux ARM64 DEB | Debian 13 断网容器安装成功，在 Xvfb 桌面打开、编辑、保存并保留 BOM |

macOS 安装包尚未公证，Windows 安装包尚未签名。

- Chromium 的全套 30 项测试、Rust 的 15 项测试及 WebKit 的相关界面测试通过。侧栏双向过渡、菜单开关、系统减少动态效果和焦点恢复均已验证。分批检查默认明暗、四款内置、八款本机 Typora 主题和一个导入夹具的悬停、按下及选中态，受检文字样本最低对比度为 5.21:1。
- macOS 原生窗口从旧单模型配置迁移，在设置页添加供应商及模型并验证重启保留选择。Chat Completions 驱动本机 Qwen 改写选区，结果经差异审阅应用后可撤销。Anthropic Messages 和 Responses 通过独立的本机 SSE 夹具核对请求地址、模型 ID 和会话隔离。Responses 的测试密钥经过系统钥匙串，并核对配置文件没有密钥明文。
- 本机验证 HTML、PDF、PNG 和 DOCX 导出、DOCX 导回、MCP 双向调用、插件离线安装及外部改动冲突。动画关闭后侧栏即时展开和收起，强制退出后保留关闭状态。

用发布配置在 Apple M1 Pro、32 GB、macOS 27.2.1 上启动三个独立进程，沿用 1 MiB 和 10 MiB 固定样本。启动为 732–977 ms，打开 1 MiB 为 77–95 ms，输入到下一帧的 P95 为 18–26 ms。10 MiB 打开为 130–132 ms，滚动到底编辑后保存为 119–146 ms，首屏挂载 28 行。主进程 RSS 包括启动时的 114–120 MiB 和 10 MiB 往返后的 199–202 MiB。

### 0.2.3

安装包和 SHA-256 校验文件位于 `release/0.2.3/`，构建源为 `de3ef2b`。市场提交 `5e2f897` 包含九款插件。匿名下载核对了所有包的摘要、接口和版本，前一版六款的包和地址均保留。[公网目录](https://lw5959.github.io/yeyu-plugin-market/index.json) · [市场发布提交](https://github.com/Lw5959/yeyu-plugin-market/commit/5e2f897)

- macOS 原生 QA 从公网安装了三款新插件，并验证内置安装。批量格式化预览三份文件后只保存勾选且版本仍匹配的文件。打开中的文件同步，BOM 和混合行尾保留。
- 图片整理在确认前未复制资源，三类操作均通过，包括取消、应用和再次运行。两条相同内容的引用共用一个副本，检查了实际副本与两份原图字节。链接更新可撤销、重做和保存。表格排版保留了中文、转义竖线和列对齐。
- Linux ARM64 在 Debian 13 断网容器中安装三款新插件，并用原生文件选择器选择两份文档，预览后实际写回。通过「文件」菜单设置默认应用，再用系统默认打开带中文和空格的 `.md` 文件，完成编辑和保存。确认 `.desktop` 声明 `text/markdown` 并传入文件参数。
- macOS Universal DMG 通过镜像、签名、文档类型和两种架构的命令行启动检查，Intel 使用 Rosetta。Windows x64 NSIS 通过构建和安装档案校验，生成的安装脚本包含默认应用登记。macOS 系统确认和 Windows 设置切换待实机验证。macOS 公证与 Windows 签名待完成。

### 0.2.2

安装包和 SHA-256 校验文件位于 `release/0.2.2/`，构建源为 `64ddbed`。六款插件随包提供，公网市场由 `792f84a` 发布。已匿名下载全部六个包，核对 SHA-256、身份、版本和接口。[公网目录](https://lw5959.github.io/yeyu-plugin-market/index.json) · [市场发布提交](https://github.com/Lw5959/yeyu-plugin-market/commit/792f84a)

| 安装包 | 验收 |
|---|---|
| macOS Universal DMG | Apple Silicon 上用原生 QA 窗口从官方市场实际下载 JavaScript 包，并验证三款插件的安装、运行、差异应用和撤销。测试了 CSV 往返、中文排版保留代码、重复标题跳转及目录移除。八套本机 Typora 主题、协作子菜单、导出、文档往返和恢复通过。DMG 校验和临时签名验证通过，`arm64` 与 `x86_64` 均通过命令行启动检查，后者使用 Rosetta。 |
| Windows x64 NSIS | 交叉构建和安装档案校验通过。安装包未签名，Windows 原生窗口待验收。 |
| Linux ARM64 DEB | Debian 13 断网容器安装成功。通过 Xvfb 桌面打开、编辑、保存并保留 BOM。市场主动切换到内置目录安装 JavaScript 表格转换，自动回退到内置目录后安装 Rust 中文排版。 |

macOS 公证和 Intel 物理设备验收、Linux x64 安装包仍待完成。

0.2.2 的两次独立性能复测均在等待首帧结果时超时。性能表保留此前发布配置的实测数据。

### 历史版本

0.2.1 安装包和 SHA-256 校验文件位于 `release/0.2.1/`，构建源为 `501dbe0`。该版本的三个插件由市场提交 `8a5f9a1` 发布。

0.2.0、0.1.4 和 0.1.3 的安装包仍在各版本目录，构建源分别为 `5c67e00`、`db9debd` 和 `ecb99ef`。

| 安装包 | 验收 |
|---|---|
| macOS Universal DMG | Apple Silicon 原生 QA 窗口通过官方市场首次安装、在线请求挂起时的内置安装、导出、文档往返和草稿恢复。DMG 含 `arm64` 和 `x86_64`。只读挂载后校验应用临时签名，x86_64 在 Rosetta 下通过命令行启动检查。公证待完成。 |
| Windows x64 NSIS | 交叉构建与安装档案校验通过。安装包未签名，Windows 原生窗口待验收。 |
| Linux ARM64 DEB | Debian 13 容器中安装。在断网容器的 WebKitGTK 与 Xvfb 桌面窗口中分别通过直接切换和自动回退安装任务清单。打开、编辑和保存 Markdown 通过，原文件 BOM 保留。 |

Intel 物理 Mac、Linux x64 安装包和人工中文拼音候选操作待验收。三种 AI 协议均在本机真实模型上通过，远程账号鉴权待验收。Typora 功能差异及后续里程碑见[功能对照表](feature-matrix.md)。

## 复测命令

```sh
pnpm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path examples/plugins/workflows/Cargo.toml
node tests/editor-browser.mjs
```

在 macOS 有桌面会话的环境中，可以运行以下 QA 构建。先留出一个系统临时目录，确保发布构建继续使用项目自己的 `dist/`。

```sh
qa_dist=$(mktemp -d)
INKLETTER_QA=1 pnpm exec vite build --outDir "$qa_dist"
qa_config=$(node -p 'JSON.stringify({identifier:"io.inkletter.markdown.qa",build:{frontendDist:process.argv[1],beforeBuildCommand:""}})' "$qa_dist")
pnpm tauri build --features qa --config "$qa_config" --no-bundle --ci
node scripts/native-qa.mjs src-tauri/target/release/inkletter measure
```

`startup` 用于在 macOS 慢启动环境验证原生首屏输入与正式编辑器交接。`clipboard` 会实际替换系统剪贴板，运行前请保留需要的内容。两者均替换示例命令最后的 `measure` 参数。

完整验收用 `full` 参数。用 `titlebar` 模拟 WebView 停在旧尺寸，再通过标题栏双击放大和还原，核对 AppKit、WebView、网页视口和状态栏的位置。用 `windows` 在真实窗口核对 Markdown、TXT 同时打开、重复打开聚焦、独立撤销、插件和更新开窗，以及取消或确认放弃编辑。用 `vault` 验证保存测试密钥和重启后鉴权。要核对 macOS 文件关联，给 QA 构建打包 `.app`，将路径传给 `INKLETTER_QA_FINDER_BUNDLE` 后运行 `finder-open`。设置 `INKLETTER_QA_FINDER_WARM=1` 可复测已有空白窗口时的打开方式。用 `opencode` 离线安装插件，检查工作区授权，再按生成的配置测试 MCP 搜索、读取、选区、建议和审阅保存。

设置 `INKLETTER_QA_AI_SETTINGS` 为一份已有 `ai.json` 的路径，再用 `writing-live` 测试其中已选模型。验收在独立目录中使用样稿和测试对话，核对斜杠选用技能、逐轮审批、差异应用、`/compact` 和摘要续接。支持缓存统计的模型可用 `INKLETTER_QA_CACHE=1` 检查续问命中，支持图片输入的模型可用 `INKLETTER_QA_VISION=1` 验证读图。macOS 使用该模型在墨笺密钥库里的加密记录，临时凭据副本在验收结束后清理。

可设置 `INKLETTER_PANDOC`、`INKLETTER_TEST_MODEL_URL`、`INKLETTER_TEST_MODEL`。`INKLETTER_TEST_THEMES` 接受 `[{ "path": "/path/to/theme.css", "name": "主题名" }]`，`INKLETTER_TEST_TYPORA` 接受期望从本机发现的主题名列表，例如 `["github", "night"]`。测试本机设置预览与迁移时可设置 `INKLETTER_TEST_TYPORA_CONFIG=1`。脚本会打印临时证据路径。

可把 `INKLETTER_TEST_THEME_SNAPSHOTS` 指向验收目录下的 `app-data/themes`，再运行 `pnpm test` 将导入主题加入交互回归。设置 `INKLETTER_TEST_WEBKIT=1` 并安装 Playwright 的 WebKit 后，可以用同一批主题复测 WebKit。

运行原生 `full` 验收时可设置 `INKLETTER_TEST_PUBLIC_MARKET=https://lw5959.github.io/inkletter-plugin-market/index.json`，验证首次打开时的官方目录连接、实际包下载，以及从自定义源恢复到官方市场。
