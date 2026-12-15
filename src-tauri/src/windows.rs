use crate::store::{canonical, err, file_name};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, Monitor, PhysicalPosition, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tokio::sync::oneshot;
use uuid::Uuid;

pub const OPEN_EVENT: &str = "inkletter:document-open";
const PANEL_URL: &str = "about:blank";
const PANEL_CLOSED_EVENT: &str = "inkletter:panel-closed";

#[derive(Clone, Serialize)]
pub struct OpenRequest {
    path: PathBuf,
    line: Option<usize>,
    anchor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    file: Option<crate::files::FileSnapshot>,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum WindowRequest {
    File(OpenRequest),
    Tab { tab: serde_json::Value },
}

struct PendingOpen {
    path: PathBuf,
    line: Option<usize>,
    anchor: Option<String>,
    snapshot: Arc<OnceLock<crate::files::FileSnapshot>>,
    preload: Option<tauri::async_runtime::JoinHandle<()>>,
}

impl PendingOpen {
    fn new(path: PathBuf, line: Option<usize>, preload: bool) -> Self {
        let snapshot = Arc::new(OnceLock::new());
        let task = preload.then(|| {
            let source = path.clone();
            let result = snapshot.clone();
            // 原生首屏和正式编辑器必须使用同一次预读，不能把早期编辑套到另一个磁盘版本上。
            tauri::async_runtime::spawn_blocking(move || {
                if let Ok(file) = crate::files::read(&source) {
                    let _ = result.set(file);
                }
            })
        });
        Self {
            path,
            line,
            anchor: None,
            snapshot,
            preload: task,
        }
    }

    fn abort(self) {
        if let Some(handle) = self.preload {
            handle.abort();
        }
    }

    async fn finish(self) -> OpenRequest {
        if let Some(handle) = self.preload {
            let _ = handle.await;
        }
        OpenRequest {
            path: self.path,
            line: self.line,
            anchor: self.anchor,
            file: Arc::unwrap_or_clone(self.snapshot).into_inner(),
        }
    }
}

#[derive(Default)]
struct Document {
    path: Option<PathBuf>,
    tabs: Vec<PathBuf>,
    pending: Option<PendingOpen>,
    tab: Option<serde_json::Value>,
    receipt: Option<oneshot::Sender<Result<(), String>>>,
    dirty: bool,
    ready: bool,
    shown: bool,
    painted: bool,
}

impl Document {
    #[cfg(target_os = "macos")]
    fn startup_content(&self) -> crate::titlebar::StartupContent {
        use crate::titlebar::StartupContent;
        if let Some(tab) = &self.tab {
            let text = tab["draft"]["text"].as_str().or_else(|| tab["file"]["text"].as_str());
            return StartupContent::Transfer(text.unwrap_or_default().to_owned());
        }
        // 尚未确认恢复的草稿不能被空白首屏覆盖。
        if self.ready || self.dirty {
            return StartupContent::Waiting;
        }
        match &self.pending {
            Some(request) => request.snapshot.get().cloned()
                .map(StartupContent::File).unwrap_or(StartupContent::Waiting),
            None => StartupContent::New,
        }
    }

    fn select(&mut self, path: PathBuf, line: Option<usize>, anchor: Option<String>) {
        if self.path.as_ref() == Some(&path) && line.is_none() && anchor.is_none() {
            return;
        }
        let mut request = PendingOpen::new(path, line, false);
        request.anchor = anchor;
        if let Some(previous) = self.pending.replace(request) {
            previous.abort();
        }
    }
}

#[derive(Clone)]
struct ChildWindow {
    owner: String,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    modal: bool,
}

#[derive(Default)]
struct Registry {
    documents: BTreeMap<String, Document>,
    children: BTreeMap<String, ChildWindow>,
    last_focused: Option<String>,
    closing_for_quit: Option<String>,
    started: bool,
    launch_paths: Vec<PathBuf>,
}

#[derive(Default)]
pub struct Windows(Mutex<Registry>);

// 草稿按窗口单独落盘。旧版 recovery.json 仍由主窗口读取。
pub fn recovery_file(label: &str) -> String {
    if label == "main" {
        "recovery.json".into()
    } else {
        format!("recovery/{label}.json")
    }
}

fn document_label() -> String {
    format!("document-{}", Uuid::new_v4().simple())
}

fn recovery_labels(data: &Path) -> Vec<String> {
    let mut labels = Vec::new();
    if let Ok(entries) = fs::read_dir(data.join("recovery")) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(label) = name.to_str().and_then(|name| name.strip_suffix(".json")) else {
                continue;
            };
            if label
                .strip_prefix("document-")
                .is_some_and(|id| Uuid::try_parse(id).is_ok())
            {
                labels.push(label.into());
            }
        }
    }
    labels.sort_unstable();
    labels
}

fn panel_spec(fragment: &str) -> Option<(&str, bool, u16, u16)> {
    let mut parts = fragment.split('/');
    let modal = match parts.next()? {
        "inkletter-modal" => true,
        "inkletter-tool" => false,
        _ => return None,
    };
    let label = parts.next()?;
    Uuid::try_parse(label.strip_prefix("panel-")?).ok()?;
    let width = parts.next()?.parse().ok()?;
    let height = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(1..=4096).contains(&width) || !(1..=4096).contains(&height) {
        return None;
    }
    Some((label, modal, width, height))
}

fn position_panel(
    window: &WebviewWindow,
    owner: &WebviewWindow,
    monitor: &Monitor,
) -> tauri::Result<()> {
    let anchor = owner.outer_position()?;
    let parent = owner.outer_size()?;
    let panel = window.outer_size()?;
    let area = monitor.work_area();
    // 按两个窗口的外框对齐，同时给菜单栏、任务栏和 Dock 留出系统保留区域。
    let align = |anchor: i32, parent: u32, panel: u32, start: i32, available: u32| {
        (anchor + (parent as i32 - panel as i32) / 2)
            .clamp(start, start + available.saturating_sub(panel) as i32)
    };
    let position = PhysicalPosition::new(
        align(
            anchor.x,
            parent.width,
            panel.width,
            area.position.x,
            area.size.width,
        ),
        align(
            anchor.y,
            parent.height,
            panel.height,
            area.position.y,
            area.size.height,
        ),
    );
    // AppKit 在不同缩放比例的显示器之间使用同一套逻辑坐标。
    #[cfg(target_os = "macos")]
    let position = position.to_logical::<f64>(monitor.scale_factor());
    window.set_position(position)
}

fn create_editor(
    app: &AppHandle,
    label: &str,
    document: Document,
) -> Result<WebviewWindow, String> {
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .cloned()
        .ok_or("缺少文档窗口配置")?;
    config.label = label.into();
    if document.tab.is_some()
        && let Ok(point) = app.cursor_position()
        && let Ok(Some(monitor)) = app.monitor_from_point(point.x, point.y)
    {
        // 拖到另一块屏幕时，新窗口的标题栏应留在松手所在屏幕的工作区内。
        let scale = monitor.scale_factor();
        let cursor = point.to_logical::<f64>(scale);
        let origin = monitor.work_area().position.to_logical::<f64>(scale);
        let size = monitor.work_area().size.to_logical::<f64>(scale);
        config.x = Some((cursor.x - 100.).clamp(origin.x, origin.x + (size.width - config.width).max(0.)));
        config.y = Some((cursor.y - 20.).clamp(origin.y, origin.y + (size.height - config.height).max(0.)));
    }
    // 正常启动只展示编辑器首帧；WebKit 尚未响应时先交给系统文本视图。
    config.visible = false;
    {
        let windows = app.state::<Windows>();
        let mut registry = windows.0.lock().map_err(err)?;
        let registered = registry.documents.entry(label.into()).or_insert(document);
        if let Some(path) = &registered.path {
            config.title = file_name(path);
        }
    }
    let owner = label.to_owned();
    let handle = app.clone();
    let panels = !cfg!(feature = "qa") || std::env::var_os("INKLETTER_QA_NATIVE_PANELS").is_some();
    let built = WebviewWindowBuilder::from_config(app, &config).and_then(|builder| {
        builder
            .enable_clipboard_access()
            .on_navigation(|url| {
                url.as_str() == "about:blank"
                    || url.scheme() == "tauri"
                    || url.host_str() == Some("tauri.localhost")
                    || (cfg!(debug_assertions)
                        && matches!(url.host_str(), Some("127.0.0.1" | "localhost")))
            })
            .initialization_script(format!("window.__INKLETTER_DESKTOP_WINDOWS__ = {panels};"))
            .on_new_window(move |mut url, features| {
                use tauri::webview::NewWindowResponse;
                let Some((label, modal, width, height)) = url.fragment().and_then(panel_spec)
                else {
                    return NewWindowResponse::Deny;
                };
                let label = label.to_owned();
                // 在 opener 的初始空白页挂载组件。片段只传窗口标识和尺寸，避免触发二次导航。
                url.set_fragment(None);
                if url.as_str() != PANEL_URL {
                    return NewWindowResponse::Deny;
                }
                let Some(parent) = handle.get_webview_window(&owner) else {
                    return NewWindowResponse::Deny;
                };
                let monitor = parent.current_monitor().ok().flatten();
                let mut builder =
                    WebviewWindowBuilder::new(&handle, label, WebviewUrl::External(url))
                        .window_features(features)
                        .inner_size(f64::from(width), f64::from(height))
                        .title("墨笺")
                        .visible(false)
                        .focused(false)
                        .skip_taskbar(true)
                        .on_navigation(|url| url.as_str() == PANEL_URL)
                        .on_new_window(|_, _| NewWindowResponse::Deny)
                        .on_document_title_changed(|window, title| {
                            let _ = window.set_title(&title);
                        });
                #[cfg(not(target_os = "macos"))]
                if modal {
                    // 需要阻止文档输入的窗口保留原生父子关系，独立工具仅登记文档归属。
                    let Ok(attached) = builder.parent(&parent) else {
                        return NewWindowResponse::Deny;
                    };
                    builder = attached;
                }
                if let Some(monitor) = &monitor {
                    let start = monitor
                        .work_area()
                        .position
                        .to_logical::<f64>(monitor.scale_factor());
                    builder = builder.position(start.x, start.y).prevent_overflow();
                }
                let Ok(window) = builder.build() else {
                    return NewWindowResponse::Deny;
                };
                if let Ok(mut registry) = handle.state::<Windows>().0.lock() {
                    registry.children.insert(
                        window.label().into(),
                        ChildWindow {
                            owner: owner.clone(),
                            modal,
                        },
                    );
                }
                let panel_bg = match parent.theme() {
                    Ok(tauri::Theme::Dark) => tauri::window::Color(33, 33, 33, 255),
                    _ => tauri::window::Color(255, 255, 255, 255),
                };
                let _ = window.set_background_color(Some(panel_bg));
                if let Some(monitor) = &monitor {
                    let _ = position_panel(&window, &parent, monitor);
                }
                // 保持子窗隐藏，待前端写入标题、加载样式并打开对话框后再由 desktop_panel_show 展示。
                NewWindowResponse::Create { window }
            })
            .build()
    });
    let window = match built {
        Ok(window) => window,
        Err(error) => {
            app.state::<Windows>()
                .0
                .lock()
                .map_err(err)?
                .documents
                .remove(label);
            return Err(err(error));
        }
    };
    // 窗口创建即按系统明暗设置初始不透明底色，避免 macOS 透明标题栏仅露红绿灯及 Windows 深色冷启动闪白。
    let dark = matches!(window.theme(), Ok(tauri::Theme::Dark));
    let initial_bg = if dark {
        tauri::window::Color(33, 33, 33, 255)
    } else {
        tauri::window::Color(255, 255, 255, 255)
    };
    let _ = window.set_background_color(Some(initial_bg));
    #[cfg(target_os = "macos")]
    crate::titlebar::sync_webview_on_resize(&window);
    {
        let fallback_app = app.clone();
        let fallback_label = label.to_owned();
        let fallback_window = window.clone();
        tauri::async_runtime::spawn(async move {
            #[cfg(target_os = "macos")]
            let delay = std::time::Duration::from_millis(320);
            #[cfg(not(target_os = "macos"))]
            let delay = std::time::Duration::from_millis(1200);
            tokio::time::sleep(delay).await;
            // 在主线程再判断，避免首帧已经移除加载层后，延迟任务又盖住编辑器。
            let _ = fallback_app.run_on_main_thread(move || {
                let windows = fallback_window.state::<Windows>();
                let Ok(mut registry) = windows.0.lock() else { return };
                let Some(doc) = registry.documents.get_mut(&fallback_label) else { return };
                if doc.painted || doc.shown { return }
                doc.shown = true;
                #[cfg(target_os = "macos")]
                let source = doc.startup_content();
                drop(registry);
                #[cfg(target_os = "macos")]
                crate::titlebar::show_loading_overlay(&fallback_window, dark, source);
                let _ = fallback_window.show();
                let _ = fallback_window.set_focus();
                #[cfg(all(feature = "qa", target_os = "macos"))]
                if std::env::var_os("INKLETTER_QA_STARTUP").is_some() {
                    tauri::async_runtime::spawn(crate::qa::startup_input(fallback_window));
                }
            });
        });
    }
    #[cfg(target_os = "linux")]
    if panels {
        use webkit2gtk::{SettingsExt, WebViewExt};
        // 恢复草稿等提示在加载时打开，也需要走受控的子窗口入口。
        window
            .with_webview(|native| {
                if let Some(settings) = native.inner().settings() {
                    settings.set_javascript_can_open_windows_automatically(true);
                }
            })
            .map_err(err)?;
    }
    Ok(window)
}

pub fn startup(app: &AppHandle, data: &Path, mut paths: Vec<PathBuf>) -> Result<(), String> {
    #[derive(Deserialize)]
    struct DraftPath {
        path: Option<PathBuf>,
    }
    let store = app.state::<crate::store::Store>();
    let recovering = |label: &str| {
        let name = recovery_file(label);
        Document {
            path: store
                .read::<Option<DraftPath>>(&name)
                .ok()
                .flatten()
                .and_then(|draft| draft.path),
            dirty: data.join(&name).is_file(),
            ..Default::default()
        }
    };
    {
        let windows = app.state::<Windows>();
        let mut registry = windows.0.lock().map_err(err)?;
        paths.append(&mut registry.launch_paths);
    }
    let mut main_doc = recovering("main");
    let mut remaining = paths.into_iter();
    let mut deferred = Vec::new();
    // 冷启动直开文件时在创建 WebView 前即启动后台预读并写入窗口标题，与 WebView 初始化并行。
    if main_doc.path.is_none() && !main_doc.dirty {
        for candidate in remaining.by_ref() {
            if let Ok(path) = canonical(&candidate)
                && path.is_file()
            {
                main_doc.path = Some(path.clone());
                main_doc.pending = Some(PendingOpen::new(path, None, true));
                break;
            }
            deferred.push(candidate);
        }
    }
    deferred.extend(remaining);
    create_editor(app, "main", main_doc)?;
    for label in recovery_labels(data) {
        create_editor(app, &label, recovering(&label))?;
    }
    {
        let windows = app.state::<Windows>();
        let mut registry = windows.0.lock().map_err(err)?;
        registry.started = true;
        deferred.append(&mut registry.launch_paths);
    }
    open_paths(app, deferred, None, Some("main"))
}

pub fn open_external_paths(app: &AppHandle, mut paths: Vec<PathBuf>) -> Result<(), String> {
    {
        let windows = app.state::<Windows>();
        let mut registry = windows.0.lock().map_err(err)?;
        if !registry.started {
            // Finder 冷启动可能先给出文件，再触发 Tauri 的窗口初始化。
            registry.launch_paths.append(&mut paths);
            return Ok(());
        }
    }
    open_paths(app, paths, None, Some("main"))
}

pub fn argument_paths(args: impl IntoIterator<Item = PathBuf>, cwd: &Path) -> Vec<PathBuf> {
    args.into_iter()
        .map(|path| {
            if path.is_absolute() {
                path
            } else {
                cwd.join(path)
            }
        })
        .filter(|path| crate::workspace::markdown(path) && path.is_file())
        .collect()
}

pub fn open_paths(
    app: &AppHandle,
    paths: Vec<PathBuf>,
    line: Option<usize>,
    reuse: Option<&str>,
) -> Result<(), String> {
    let mut failure = None;
    for path in paths {
        if let Err(error) = open_path(app, path, line, reuse) {
            failure = Some(error);
        }
    }
    failure.map_or(Ok(()), Err)
}

fn open_path(
    app: &AppHandle,
    path: PathBuf,
    line: Option<usize>,
    reuse: Option<&str>,
) -> Result<(), String> {
    let path = canonical(&path).map_err(err)?;
    if !path.is_file() {
        return Err("请选择一个文档文件".into());
    }
    let title = file_name(&path);
    let (label, create, update_title, already_shown) = {
        let windows = app.state::<Windows>();
        let mut registry = windows.0.lock().map_err(err)?;
        if let Some((label, document)) = registry
            .documents
            .iter_mut()
            .find(|(_, doc)| doc.path.as_ref() == Some(&path) || doc.tabs.contains(&path))
        {
            document.select(path, line, None);
            (label.clone(), false, false, document.shown)
        } else {
            // 原生首屏可能已经在输入新文档，不能让后来到达的 Finder 打开事件覆盖它。
            let available = |doc: &Document| {
                doc.path.is_none() && !doc.dirty && doc.pending.is_none() && doc.receipt.is_none()
                    && (!cfg!(target_os = "macos") || !doc.shown || doc.painted)
            };
            let label = reuse
                .filter(|label| registry.documents.get(*label).is_some_and(available))
                .or_else(|| {
                    registry
                        .documents
                        .get("main")
                        .filter(|doc| !doc.ready && available(doc))
                        .map(|_| "main")
                });
            let create = label.is_none();
            let label = label.map(str::to_owned).unwrap_or_else(document_label);
            // 先登记路径再创建窗口，两个来源同时打开同一文件时共享这次创建。
            let slot = registry.documents.entry(label.clone()).or_default();
            let already_shown = slot.shown;
            slot.path = Some(path.clone());
            if let Some(previous) = slot.pending.replace(PendingOpen::new(path, line, true)) {
                previous.abort();
            }
            (label, create, !create, already_shown)
        }
    };
    if create {
        create_editor(app, &label, Document::default())?;
    } else if let Some(window) = app.get_webview_window(&label) {
        if update_title {
            let _ = window.set_title(&title);
        }
        notify_open(&window, already_shown)?;
    }
    Ok(())
}

fn notify_open(window: &WebviewWindow, shown: bool) -> Result<(), String> {
    if shown {
        let _ = window.unminimize();
        window.show().map_err(err)?;
        window.set_focus().map_err(err)?;
    }
    window.emit_to(window.label(), OPEN_EVENT, ()).map_err(err)
}

#[tauri::command]
pub async fn document_in_other_window(
    window: WebviewWindow,
    path: PathBuf,
    focus: bool,
    line: Option<usize>,
    anchor: Option<String>,
) -> Result<bool, String> {
    // 移窗后，文件树、最近打开和文内链接仍须指向持有缓冲区的窗口。
    // 改名和删除目录则要检查其下的全部打开文件，不切换焦点。
    let path = canonical(&path).map_err(err)?;
    let (label, shown) = {
        let windows = window.state::<Windows>();
        let mut registry = windows.0.lock().map_err(err)?;
        let Some((label, document)) = registry.documents.iter_mut().find(|(label, doc)| {
            label.as_str() != window.label() && doc.path.iter().chain(&doc.tabs).any(|entry| {
                if focus { entry == &path } else { entry.starts_with(&path) }
            })
        }) else {
            return Ok(false);
        };
        if !focus {
            return Ok(true);
        }
        document.select(path, line, anchor);
        (label.clone(), document.shown)
    };
    let Some(owner) = window.get_webview_window(&label) else {
        return Ok(false);
    };
    notify_open(&owner, shown)?;
    Ok(true)
}

pub fn on_window_event(label: &str, app: &AppHandle, event: &WindowEvent) {
    let windows = app.state::<Windows>();
    #[cfg(target_os = "macos")]
    if let WindowEvent::CloseRequested { api, .. } = event
        && let Some(draft) = crate::titlebar::startup_draft(label)
        && let Err(error) = app.state::<crate::store::Store>().write(&recovery_file(label), &draft)
    {
        api.prevent_close();
        eprintln!("启动草稿写入失败：{error}");
        if let Ok(mut registry) = windows.0.lock() { registry.closing_for_quit = None; }
    }
    let (owner, children, continue_quit) = {
        let Ok(mut registry) = windows.0.lock() else {
            return;
        };
        if matches!(event, WindowEvent::Focused(true)) {
            if registry.documents.contains_key(label) {
                registry.last_focused = Some(label.into());
            } else if let Some(child) = registry.children.get(label) {
                registry.last_focused = Some(child.owner.clone());
            }
        }
        if !matches!(event, WindowEvent::Destroyed) {
            return;
        }
        let owner = registry.children.remove(label).map(|child| child.owner);
        registry.documents.remove(label);
        let advance = registry.closing_for_quit.as_deref() == Some(label);
        if advance {
            registry.closing_for_quit = None;
        }
        let children = registry
            .children
            .iter()
            .filter(|(_, child)| child.owner == label)
            .map(|(child, _)| child.clone())
            .collect::<Vec<_>>();
        (owner, children, advance)
    };
    if let Some(owner) = owner {
        let _ = app.emit_to(owner, PANEL_CLOSED_EVENT, label);
    }
    for child in children {
        if let Some(window) = app.get_webview_window(&child) {
            let _ = window.destroy();
        }
    }
    if continue_quit {
        request_quit(app);
    }
}

fn owned_panel(window: &WebviewWindow, label: &str) -> Result<Option<(WebviewWindow, bool)>, String> {
    let windows = window.state::<Windows>();
    let registry = windows.0.lock().map_err(err)?;
    match registry.children.get(label) {
        Some(child) if child.owner == window.label() => Ok(window
            .get_webview_window(label)
            .map(|panel| (panel, child.modal))),
        Some(_) => Err("工具窗口属于另一份文档".into()),
        None => Ok(None),
    }
}

#[cfg(target_os = "macos")]
fn attach_modal_parent(parent: &WebviewWindow, panel: &WebviewWindow) {
    use objc2_app_kit::{NSWindow, NSWindowOrderingMode};
    let parent_win = parent.clone();
    let child_win = panel.clone();
    // macOS 的 addChildWindow 会立即把隐藏子窗推到屏幕前台，必须延后到面板就绪显示时再挂载。
    let _ = parent.run_on_main_thread(move || {
        let Ok(parent_ptr) = parent_win.ns_window() else {
            return;
        };
        let Ok(child_ptr) = child_win.ns_window() else {
            return;
        };
        if let (Some(parent_ns), Some(child_ns)) = unsafe {
            (
                parent_ptr.cast::<NSWindow>().as_ref(),
                child_ptr.cast::<NSWindow>().as_ref(),
            )
        } && child_ns.isVisible()
            && child_ns.parentWindow().is_none()
        {
            unsafe { parent_ns.addChildWindow_ordered(child_ns, NSWindowOrderingMode::Above) };
            child_ns.makeKeyAndOrderFront(None);
        }
    });
}

#[tauri::command]
pub fn desktop_panel_show(
    window: WebviewWindow,
    label: String,
    title: Option<String>,
) -> Result<(), String> {
    let Some((panel, modal)) = owned_panel(&window, &label)? else {
        return Ok(());
    };
    if let Some(title) = title.filter(|value| !value.trim().is_empty()) {
        let _ = panel.set_title(&title);
    }
    if let Some(monitor) = window.current_monitor().ok().flatten() {
        let _ = position_panel(&panel, &window, &monitor);
    }
    panel.show().map_err(err)?;
    #[cfg(target_os = "macos")]
    if modal {
        attach_modal_parent(&window, &panel);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = modal;
    panel.set_focus().map_err(err)?;
    Ok(())
}

#[tauri::command]
pub fn desktop_panel_close(window: WebviewWindow, label: String) -> Result<(), String> {
    if let Some((panel, _)) = owned_panel(&window, &label)? {
        // WebView 关闭页面后，系统窗口仍可能存在。需要销毁对应的原生窗口。
        panel.destroy().map_err(err)?;
    }
    Ok(())
}

#[tauri::command]
pub fn desktop_panel_resize(
    window: WebviewWindow,
    label: String,
    height: u16,
) -> Result<(), String> {
    if !(1..=4096).contains(&height) {
        return Err("窗口高度超出范围".into());
    }
    let Some((panel, _)) = owned_panel(&window, &label)? else {
        return Ok(());
    };
    let scale = panel.scale_factor().map_err(err)?;
    let content = panel.inner_size().map_err(err)?;
    let mut height = f64::from(height);
    let monitor = panel.current_monitor().map_err(err)?;
    if let Some(monitor) = &monitor {
        let titlebar = panel
            .outer_size()
            .map_err(err)?
            .height
            .saturating_sub(content.height);
        let available = monitor.work_area().size.height.saturating_sub(titlebar);
        height = height.min((f64::from(available) / scale).max(1.));
    }
    panel
        .set_size(LogicalSize::new(f64::from(content.width) / scale, height))
        .map_err(err)?;
    // 更新说明扩展时仍以文档窗口为参照，将外框限制在当前显示器内。
    if let Some(monitor) = &monitor {
        let _ = position_panel(&panel, &window, monitor);
    }
    Ok(())
}

pub fn request_quit(app: &AppHandle) {
    let label = {
        let windows = app.state::<Windows>();
        let Ok(mut registry) = windows.0.lock() else {
            return;
        };
        if registry.closing_for_quit.is_some() {
            return;
        }
        // 先处理有编辑的窗口，任何一个选择继续编辑时立即停止退出流程。
        let next = registry
            .documents
            .iter()
            .max_by_key(|(label, doc)| (doc.dirty, registry.last_focused.as_ref() == Some(*label)))
            .map(|(label, _)| label.clone());
        registry.closing_for_quit = next.clone();
        next
    };
    if let Some(window) = label
        .as_deref()
        .and_then(|label| app.get_webview_window(label))
    {
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = window.close();
    } else if label.is_some()
        && let Ok(mut registry) = app.state::<Windows>().0.lock()
    {
        registry.closing_for_quit = None;
    }
}

#[tauri::command]
pub fn document_quit_cancel(windows: tauri::State<'_, Windows>) -> Result<(), String> {
    windows.0.lock().map_err(err)?.closing_for_quit = None;
    Ok(())
}

pub fn front_editor(app: &AppHandle) -> Option<WebviewWindow> {
    let (labels, last_focused) = {
        let windows = app.state::<Windows>();
        let registry = windows.0.lock().ok()?;
        (
            registry.documents.keys().cloned().collect::<Vec<_>>(),
            registry.last_focused.clone(),
        )
    };
    labels
        .iter()
        .filter_map(|label| app.get_webview_window(label))
        .find(|window| window.is_focused().unwrap_or(false))
        .or_else(|| {
            last_focused
                .as_ref()
                .and_then(|label| app.get_webview_window(label))
        })
        .or_else(|| {
            labels
                .iter()
                .find_map(|label| app.get_webview_window(label))
        })
}

#[tauri::command]
pub async fn document_windows_open(
    paths: Vec<PathBuf>,
    line: Option<usize>,
    reuse: bool,
    window: WebviewWindow,
) -> Result<(), String> {
    open_paths(
        window.app_handle(),
        paths,
        line,
        reuse.then_some(window.label()),
    )
}

#[tauri::command]
pub async fn document_window_ready(
    window: WebviewWindow,
    windows: tauri::State<'_, Windows>,
) -> Result<Option<crate::files::Recovery>, String> {
    let need_show = {
        let mut registry = windows.0.lock().map_err(err)?;
        if let Some(document) = registry.documents.get_mut(window.label()) {
            document.painted = true;
            let was_shown = document.shown;
            document.shown = true;
            !was_shown
        } else {
            true
        }
    };
    if need_show {
        window.show().map_err(err)?;
        window.set_focus().map_err(err)?;
    }
    #[cfg(target_os = "macos")]
    if !need_show {
        return crate::titlebar::hide_loading_overlay(&window).await;
    }
    Ok(None)
}

#[tauri::command]
pub async fn document_window_new(app: AppHandle, tab: Option<serde_json::Value>) -> Result<(), String> {
    let label = document_label();
    let Some(tab) = tab else {
        return create_editor(&app, &label, Document::default()).map(|_| ());
    };
    // 不能按路径重新打开：草稿可能尚无路径，且已有路径会被去重逻辑送回原窗口。
    let (send, received) = oneshot::channel();
    let document = Document {
        path: tab["path"].as_str().map(PathBuf::from),
        dirty: !tab["draft"].is_null(),
        tab: Some(tab),
        receipt: Some(send),
        ..Default::default()
    };
    let window = create_editor(&app, &label, document)?;
    // 新窗口关闭、加载失败或一直未启动时，原窗口必须保留标签和恢复草稿。
    let result = match tokio::time::timeout(std::time::Duration::from_secs(15), received).await {
        Ok(Ok(result)) => result,
        _ => Err("新窗口未接收文档，已保留原标签页".into()),
    };
    if result.is_err() {
        let _ = window.destroy();
    }
    result
}

#[tauri::command]
pub fn document_tab_received(
    window: WebviewWindow,
    windows: tauri::State<'_, Windows>,
    error: Option<String>,
) -> Result<(), String> {
    let mut registry = windows.0.lock().map_err(err)?;
    let receipt = registry.documents.get_mut(window.label())
        .and_then(|document| document.receipt.take())
        .ok_or("标签页移动已取消")?;
    receipt.send(error.map_or(Ok(()), Err)).map_err(|_| "标签页移动已取消".into())
}

#[tauri::command]
pub async fn document_window_request(
    window: WebviewWindow,
    windows: tauri::State<'_, Windows>,
) -> Result<Option<WindowRequest>, String> {
    let pending = {
        let mut registry = windows.0.lock().map_err(err)?;
        let document = registry
            .documents
            .get_mut(window.label())
            .ok_or("缺少当前文档窗口")?;
        document.ready = true;
        if let Some(tab) = document.tab.take() {
            return Ok(Some(WindowRequest::Tab { tab }));
        }
        document.pending.take()
    };
    let Some(pending) = pending else {
        return Ok(None);
    };
    Ok(Some(WindowRequest::File(pending.finish().await)))
}

#[tauri::command]
pub async fn document_window_state(
    window: WebviewWindow,
    windows: tauri::State<'_, Windows>,
    path: Option<PathBuf>,
    dirty: bool,
    tabs: Option<Vec<PathBuf>>,
) -> Result<(), String> {
    let effective = {
        let mut registry = windows.0.lock().map_err(err)?;
        let document = registry
            .documents
            .get_mut(window.label())
            .ok_or("缺少当前文档窗口")?;
        if document.pending.is_none() {
            document.path = path;
        }
        document.dirty = dirty;
        document.tabs = tabs.unwrap_or_default();
        document.path.clone()
    };
    let title = effective
        .as_deref()
        .map(file_name)
        .unwrap_or_else(|| "未命名.md".into());
    window.set_title(&title).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_open_preloads_existing_file_and_falls_back_on_missing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("README.md");
        fs::write(&path, "\u{feff}# 预读标题\r\n").unwrap();

        let loaded = tauri::async_runtime::block_on(PendingOpen::new(path.clone(), Some(2), true).finish());
        assert_eq!(loaded.path, path);
        assert_eq!(loaded.line, Some(2));
        let file = loaded.file.expect("应成功预读文件内容");
        assert_eq!(file.name, "README.md");
        assert_eq!(file.text, "# 预读标题\r\n");
        assert!(file.bom);

        let missing = dir.path().join("missing.md");
        let fallback = tauri::async_runtime::block_on(PendingOpen::new(missing.clone(), None, true).finish());
        assert_eq!(fallback.path, missing);
        assert!(fallback.file.is_none());
    }
}
