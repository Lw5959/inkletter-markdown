mod client;
pub use client::*;

use crate::{
    files,
    store::{Store, canonical, err},
    workspace,
};
use rmcp::{
    ErrorData, Json, ServerHandler, ServiceExt,
    handler::server::wrapper::Parameters,
    model::{Implementation, ServerCapabilities, ServerConfig},
    schemars::{self, JsonSchema},
    tool, tool_handler, tool_router,
    transport::stdio,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::State;

const AUTHORIZED: &str = "mcp/authorized.json";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    path: PathBuf,
    text: String,
    anchor: usize,
    head: usize,
    updated: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Proposal {
    pub id: String,
    pub workspace: PathBuf,
    pub path: PathBuf,
    pub version: String,
    pub from: usize,
    pub to: usize,
    pub replacement: String,
    pub summary: String,
    pub created: u64,
}

#[derive(Serialize)]
pub struct Local {
    allowed: bool,
    command: String,
}

fn timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn authorized(store: &Store, root: &Path) -> Result<bool, String> {
    Ok(store
        .read::<Vec<PathBuf>>(AUTHORIZED)?
        .iter()
        .any(|path| path == root))
}

fn selection_file(root: &Path) -> String {
    format!(
        "mcp/selection-{}.json",
        blake3::hash(root.as_os_str().as_encoded_bytes()).to_hex()
    )
}

fn command_for(root: &Path, store: &Store) -> Result<String, String> {
    let executable = std::env::current_exe().map_err(err)?;
    // AppImage 的挂载目录随进程退出而消失。客户端必须启动原始安装包。
    #[cfg(target_os = "linux")]
    let executable = std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_file())
        .unwrap_or(executable);
    // 以 MCP 客户端可直接粘贴的 JSON 配置携带独立参数，路径含空格时也无需转义 shell。
    serde_json::to_string_pretty(&json!({
        "mcpServers": {"inkletter": {
            "command": executable,
            "args": ["--mcp", "--workspace", &root.to_string_lossy(), "--state-dir", &store.0.to_string_lossy()],
        }},
    })).map_err(err)
}

#[tauri::command]
pub async fn mcp_local(
    root: PathBuf,
    allow: Option<bool>,
    store: State<'_, Store>,
) -> Result<Local, String> {
    let root = canonical(&root).map_err(err)?;
    if !root.is_dir() {
        return Err("请选择一个工作区文件夹".into());
    }
    let mut allowed: Vec<PathBuf> = store.read(AUTHORIZED)?;
    if let Some(value) = allow {
        allowed.retain(|path| path != &root);
        if value {
            allowed.push(root.clone());
        }
        store.write(AUTHORIZED, &allowed)?;
        if !value {
            store.remove(&selection_file(&root))?;
        }
    }
    let allowed = allowed.contains(&root);
    Ok(Local {
        allowed,
        command: if allowed {
            command_for(&root, &store)?
        } else {
            String::new()
        },
    })
}

#[tauri::command]
pub async fn mcp_selection(
    root: PathBuf,
    selection: Option<Selection>,
    store: State<'_, Store>,
) -> Result<(), String> {
    let root = canonical(&root).map_err(err)?;
    if !authorized(&store, &root)? {
        return Ok(());
    }
    let name = selection_file(&root);
    if let Some(mut selection) = selection {
        let Ok(path) = workspace::inside(&root, &selection.path) else {
            return store.remove(&name);
        };
        selection.path = path;
        selection.updated = Some(timestamp());
        return store.write(&name, &selection);
    }
    store.remove(&name)
}

#[tauri::command]
pub async fn mcp_proposals(
    root: PathBuf,
    store: State<'_, Store>,
) -> Result<Vec<Proposal>, String> {
    let root = canonical(&root).map_err(err)?;
    let folder = store.0.join("mcp/proposals");
    let mut proposals = Vec::new();
    if authorized(&store, &root)? && folder.is_dir() {
        for entry in fs::read_dir(folder).map_err(err)?.flatten() {
            if entry.path().extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            if let Ok(Some(proposal)) = store
                .read::<Option<Proposal>>(&format!(
                    "mcp/proposals/{}",
                    entry.file_name().to_string_lossy()
                ))
                .map(|item| item.filter(|entry| entry.workspace == root))
            {
                proposals.push(proposal);
            }
        }
        proposals.sort_by_key(|proposal| proposal.created);
    }
    Ok(proposals)
}

#[tauri::command]
pub async fn mcp_resolve(id: String, store: State<'_, Store>) -> Result<(), String> {
    let uuid = uuid::Uuid::parse_str(&id).map_err(err)?;
    store.remove(&format!("mcp/proposals/{uuid}.json"))
}

#[derive(Clone)]
struct WorkspaceServer {
    root: PathBuf,
    store: Store,
}

#[derive(Deserialize, JsonSchema)]
struct Search {
    query: String,
    regex: Option<bool>,
}

#[derive(Deserialize, JsonSchema)]
struct Read {
    #[schemars(
        description = "Markdown path relative to the authorized workspace, or its absolute equivalent"
    )]
    path: PathBuf,
}

#[derive(Deserialize, JsonSchema)]
struct Suggest {
    path: PathBuf,
    #[schemars(description = "Version returned by read_document")]
    version: String,
    #[schemars(description = "Start UTF-16 offset, including line endings and excluding BOM")]
    from: usize,
    #[schemars(description = "End UTF-16 offset, exclusive")]
    to: usize,
    replacement: String,
    summary: String,
}

fn mcp_error(message: impl Into<String>) -> ErrorData {
    ErrorData::invalid_params(message.into(), None)
}

fn offset_boundary(text: &str, offset: usize) -> bool {
    let mut position = 0;
    for character in text.chars() {
        if position >= offset {
            break;
        }
        position += character.len_utf16();
    }
    position == offset
}

#[tool_router]
impl WorkspaceServer {
    fn require_access(&self) -> Result<(), ErrorData> {
        if authorized(&self.store, &self.root).map_err(mcp_error)? {
            Ok(())
        } else {
            Err(mcp_error("请在墨笺的 MCP 侧栏授权此工作区"))
        }
    }

    fn document_path(&self, path: &Path) -> Result<PathBuf, ErrorData> {
        self.require_access()?;
        let path = workspace::inside(&self.root, path).map_err(mcp_error)?;
        if path.is_file() && workspace::markdown(&path) {
            Ok(path)
        } else {
            Err(mcp_error("只能读取工作区内的 Markdown 或文本文件"))
        }
    }

    #[tool(description = "Search text across Markdown documents in the user-authorized workspace")]
    fn search_documents(
        &self,
        Parameters(args): Parameters<Search>,
    ) -> Result<Json<Value>, ErrorData> {
        self.require_access()?;
        Ok(Json(json!(
            workspace::search(&self.root, &args.query, args.regex.unwrap_or(false), false)
                .map_err(mcp_error)?.matches
        )))
    }

    #[tool(description = "Read a Markdown document and its version for a later proposal")]
    fn read_document(&self, Parameters(args): Parameters<Read>) -> Result<Json<Value>, ErrorData> {
        let path = self.document_path(&args.path)?;
        Ok(Json(json!(files::read(&path).map_err(mcp_error)?)))
    }

    #[tool(
        description = "Read the active selection in Inkletter while its authorized workspace is open"
    )]
    fn current_selection(&self) -> Result<Json<Value>, ErrorData> {
        self.require_access()?;
        let selection = self
            .store
            .read::<Option<Selection>>(&selection_file(&self.root))
            .map_err(mcp_error)?
            .filter(|selection| timestamp().saturating_sub(selection.updated.unwrap_or(0)) < 15);
        Ok(Json(json!(selection)))
    }

    #[tool(
        description = "Submit a Markdown edit for review in Inkletter. The document remains intact until the user applies the proposal."
    )]
    fn suggest_edit(
        &self,
        Parameters(args): Parameters<Suggest>,
    ) -> Result<Json<Value>, ErrorData> {
        let path = self.document_path(&args.path)?;
        let file = files::read(&path).map_err(mcp_error)?;
        if file.version != args.version {
            return Err(mcp_error("文档已更新，请重新读取后再提交建议"));
        }
        if args.from > args.to
            || !offset_boundary(&file.text, args.from)
            || !offset_boundary(&file.text, args.to)
        {
            return Err(mcp_error("建议范围不是有效的 UTF-16 文本边界"));
        }
        if args.replacement.len() > 4 * 1024 * 1024 {
            return Err(mcp_error("建议替换文本超过 4 MiB 上限"));
        }
        if args.summary.chars().count() > 500 {
            return Err(mcp_error("建议说明超过 500 字符上限"));
        }
        let folder = self.store.0.join("mcp/proposals");
        if folder.is_dir()
            && fs::read_dir(&folder)
                .map(|entries| entries.take(100).count())
                .unwrap_or(0)
                >= 100
        {
            return Err(mcp_error("待审阅建议数量已达上限，请先在墨笺中处理已有建议"));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let proposal = Proposal {
            id: id.clone(),
            workspace: self.root.clone(),
            path,
            version: file.version,
            from: args.from,
            to: args.to,
            replacement: args.replacement,
            summary: args.summary,
            created: timestamp(),
        };
        self.store
            .write(&format!("mcp/proposals/{id}.json"), &proposal)
            .map_err(mcp_error)?;
        Ok(Json(json!({ "id": id, "status": "awaiting_review" })))
    }
}

#[tool_handler]
impl ServerHandler for WorkspaceServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("inkletter", env!("CARGO_PKG_VERSION")))
            .with_instructions(
                "Workspace-scoped Markdown reading, search, and user-reviewed edit suggestions.",
            )
    }
}

pub async fn serve(root: PathBuf, state_dir: PathBuf) -> Result<(), String> {
    let root = canonical(&root).map_err(err)?;
    let server = WorkspaceServer {
        root,
        store: Store(state_dir),
    };
    server.require_access().map_err(err)?;
    let service = server.serve(stdio()).await.map_err(err)?;
    service.waiting().await.map_err(err)?;
    Ok(())
}
