use crate::{
    assets::image_mime,
    store::{canonical, err, file_name},
    themes::data_uri,
};
use regex::RegexBuilder;
use serde::Serialize;
use std::{
    fs,
    path::{Component, Path, PathBuf},
};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

#[derive(Serialize)]
pub struct Entry {
    pub path: PathBuf,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<Entry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
}

#[derive(Serialize)]
pub struct Match {
    path: PathBuf,
    name: String,
    line: usize,
    preview: String,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchReport {
    pub matches: Vec<Match>,
    truncated: bool,
    oversized: usize,
    unreadable: usize,
}

pub fn markdown(path: &Path) -> bool {
    path.extension().and_then(|x| x.to_str()).is_some_and(|x| {
        [
            "md", "markdown", "mdown", "mkd", "mkdn", "mdwn", "mdtxt", "mdtext", "text", "txt",
            "rmd", "qmd", "mdx",
        ]
        .iter()
        .any(|ext| x.eq_ignore_ascii_case(ext))
    })
}

pub fn inside(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let checked = canonical(&if path.is_absolute() {
        path.to_owned()
    } else {
        root.join(path)
    })
    .map_err(err)?;
    if !checked.starts_with(root) {
        return Err("路径超出当前工作区".into());
    }
    Ok(checked)
}

fn listed(name: &str, include_hidden: bool) -> bool {
    !matches!(name, ".git" | "node_modules" | "target" | ".DS_Store")
        && (include_hidden || !name.starts_with('.'))
}

const MAX_TREE_DEPTH: usize = 24;
const MAX_TREE_ENTRIES: usize = 20_000;
const MAX_SEARCH_FILE_BYTES: u64 = 8 * 1024 * 1024;

fn read_tree(
    root: &Path,
    directory: &Path,
    hidden: bool,
    all: bool,
    filter: Option<&glob::Pattern>,
    depth: usize,
    visited: &mut usize,
) -> Result<Vec<Entry>, String> {
    if depth > MAX_TREE_DEPTH {
        return Ok(Vec::new());
    }
    let mut output = Vec::new();
    for entry in fs::read_dir(directory).map_err(err)?.flatten() {
        if *visited >= MAX_TREE_ENTRIES {
            break;
        }
        *visited += 1;
        let path = entry.path();
        let name = file_name(&path);
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if !listed(&name, hidden) || kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            if let Ok(children) = read_tree(root, &path, hidden, all, filter, depth + 1, visited)
                && (filter.is_none() || !children.is_empty())
            {
                output.push(Entry {
                    path,
                    name,
                    children: Some(children),
                    kind: None,
                });
            }
        } else if kind.is_file() {
            // 图片可以在文件树预览，全文检索仍只读取文本文档。
            let image = image_mime(&path).is_some();
            if filter.map_or_else(
                || all || image || markdown(&path),
                |pattern| {
                    let relative = path.strip_prefix(root).unwrap_or(&path);
                    pattern.matches_path_with(
                        relative,
                        glob::MatchOptions {
                            case_sensitive: !cfg!(target_os = "windows"),
                            require_literal_separator: true,
                            require_literal_leading_dot: false,
                        },
                    )
                },
            ) {
                output.push(Entry {
                    path,
                    name,
                    children: None,
                    kind: image.then_some("image"),
                });
            }
        }
    }
    output.sort_by(|a, b| {
        b.children
            .is_some()
            .cmp(&a.children.is_some())
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(output)
}

pub fn search(
    root: &Path,
    query: &str,
    regex: bool,
    include_hidden: bool,
) -> Result<SearchReport, String> {
    if query.is_empty() {
        return Ok(SearchReport::default());
    }
    let pattern = if regex {
        query.to_owned()
    } else {
        regex::escape(query)
    };
    let matcher = RegexBuilder::new(&pattern)
        .case_insensitive(true)
        .build()
        .map_err(err)?;
    let mut report = SearchReport::default();
    for entry in walkdir::WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0 || listed(&entry.file_name().to_string_lossy(), include_hidden)
        })
    {
        let Ok(entry) = entry else {
            report.unreadable += 1;
            continue;
        };
        let path = entry.path();
        if !entry.file_type().is_file() || !markdown(path) {
            continue;
        }
        if entry
            .metadata()
            .is_ok_and(|meta| meta.len() > MAX_SEARCH_FILE_BYTES)
        {
            report.oversized += 1;
            continue;
        }
        let Ok(content) = fs::read_to_string(path) else {
            report.unreadable += 1;
            continue;
        };
        // 编辑器把 CRLF、LF 和单独的 CR 都视作换行，搜索行号必须一致。
        let normalized = content.replace("\r\n", "\n").replace('\r', "\n");
        for (index, line) in normalized.trim_start_matches('\u{feff}').lines().enumerate() {
            if let Some(matched) = matcher.find(line) {
                if report.matches.len() == 1000 {
                    report.truncated = true;
                    return Ok(report);
                }
                let start = line[..matched.start()]
                    .char_indices()
                    .rev()
                    .nth(55)
                    .map_or(0, |(i, _)| i);
                let preview: String = line[start..].chars().take(180).collect();
                report.matches.push(Match {
                    path: path.to_owned(),
                    name: file_name(path),
                    line: index + 1,
                    preview,
                });
            }
        }
    }
    Ok(report)
}

fn name_component(name: &str) -> Result<&str, String> {
    let name = name.trim();
    let mut parts = Path::new(name).components();
    let stem = name.split('.').next().unwrap_or_default().to_ascii_uppercase();
    let reserved = matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if name.contains(['/', '\\', '\0', ':'])
        || name.ends_with('.')
        || reserved
        || !matches!(parts.next(), Some(Component::Normal(_)))
        || parts.next().is_some()
    {
        return Err("请输入一个有效的文件名".into());
    }
    Ok(name)
}

/// 仅规范化父目录，保留末段文件名本身（避免删除或重命名符号链接时误伤其指向的目标文件）。
fn entry_inside(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let candidate = if path.is_absolute() {
        path.to_owned()
    } else {
        root.join(path)
    };
    let parent = candidate.parent().ok_or("路径超出当前工作区")?;
    let name = candidate.file_name().ok_or("路径超出当前工作区")?;
    let parent = canonical(parent).map_err(err)?;
    if !parent.starts_with(root) {
        return Err("路径超出当前工作区".into());
    }
    let resolved = parent.join(name);
    if resolved.symlink_metadata().is_err() {
        return Err("找不到目标文件或文件夹".into());
    }
    Ok(resolved)
}

#[tauri::command]
pub async fn workspace_root(root: PathBuf) -> Result<PathBuf, String> {
    let root = canonical(&root).map_err(err)?;
    if root.is_dir() {
        Ok(root)
    } else {
        Err("请选择文件夹".into())
    }
}

#[tauri::command]
pub async fn workspace_tree(
    root: PathBuf,
    hidden: bool,
    all: bool,
    filter: Option<String>,
) -> Result<Vec<Entry>, String> {
    let root = canonical(&root).map_err(err)?;
    let filter = filter
        .as_deref()
        .map(str::trim)
        .filter(|input| !input.is_empty())
        .map(glob::Pattern::new)
        .transpose()
        .map_err(|error| format!("文件过滤规则有误：{error}"))?;
    let mut visited = 0;
    read_tree(&root, &root, hidden, all, filter.as_ref(), 0, &mut visited)
}

#[tauri::command]
pub async fn workspace_image(root: PathBuf, path: PathBuf) -> Result<String, String> {
    let path = inside(&canonical(&root).map_err(err)?, &path)?;
    data_uri(&path, false)
}

#[tauri::command]
pub async fn workspace_reveal(app: AppHandle, root: PathBuf, path: PathBuf) -> Result<(), String> {
    let path = inside(&canonical(&root).map_err(err)?, &path)?;
    app.opener().reveal_item_in_dir(path).map_err(err)
}

#[tauri::command]
pub async fn workspace_search(
    root: PathBuf,
    text: String,
    regex: bool,
    hidden: bool,
) -> Result<SearchReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        search(&canonical(&root).map_err(err)?, &text, regex, hidden)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn workspace_create(
    root: PathBuf,
    parent: PathBuf,
    name: String,
    folder: bool,
) -> Result<PathBuf, String> {
    let root = canonical(&root).map_err(err)?;
    let name = name_component(&name)?;
    let path = inside(&root, &parent)?.join(name);
    let path = if !folder && path.extension().is_none() && !name.starts_with('.') {
        path.with_extension("md")
    } else {
        path
    };
    if folder {
        fs::create_dir(&path).map_err(err)?;
    } else {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(err)?;
    }
    Ok(path)
}

#[tauri::command]
pub async fn workspace_rename(
    root: PathBuf,
    path: PathBuf,
    name: String,
) -> Result<PathBuf, String> {
    let root = canonical(&root).map_err(err)?;
    let path = entry_inside(&root, &path)?;
    if path == root {
        return Err("无法重命名工作区根目录".into());
    }
    let dest = path.with_file_name(name_component(&name)?);
    if dest == path {
        return Ok(path);
    }
    // 仅当目标与源是同一文件系统条目（如 macOS/Windows 上仅改大小写）时才放行，
    // 防止在大小写敏感系统上误覆盖同名异大小写的另一文件。
    if let Ok(dest_meta) = dest.symlink_metadata() {
        let same_entry = {
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                path.symlink_metadata()
                    .is_ok_and(|src| src.dev() == dest_meta.dev() && src.ino() == dest_meta.ino())
            }
            #[cfg(not(unix))]
            {
                let _ = dest_meta;
                canonical(&path)
                    .ok()
                    .zip(canonical(&dest).ok())
                    .is_some_and(|(a, b)| a == b)
            }
        };
        if !same_entry {
            return Err("目标名称已存在".into());
        }
    }
    fs::rename(&path, &dest).map_err(err)?;
    Ok(dest)
}

#[tauri::command]
pub async fn workspace_trash(root: PathBuf, path: PathBuf) -> Result<(), String> {
    let root = canonical(&root).map_err(err)?;
    let path = entry_inside(&root, &path)?;
    if root == path {
        return Err("无法移除工作区根目录".into());
    }
    trash::delete(path).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_reports_limit_and_skips_without_breaking_original_line_numbers() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("mixed.md"), "第一行\rneedle\r\n末行\n").unwrap();
        fs::write(root.join("invalid.md"), [0xff]).unwrap();
        let large = fs::File::create(root.join("large.md")).unwrap();
        large.set_len(MAX_SEARCH_FILE_BYTES + 1).unwrap();
        let result = search(root, "needle", false, false).unwrap();
        assert_eq!(result.matches[0].line, 2);
        assert_eq!(result.oversized, 1);
        assert_eq!(result.unreadable, 1);
        assert!(!result.truncated);
        fs::write(root.join("many.md"), "needle\n".repeat(1000)).unwrap();
        let result = search(root, "needle", false, false).unwrap();
        assert_eq!(result.matches.len(), 1000);
        assert!(result.truncated);
    }

    #[test]
    fn validates_filename_and_allows_case_only_rename() {
        assert!(name_component("note.md").is_ok());
        assert!(name_component("note.md:stream").is_err());
        assert!(name_component("CON.md").is_err());
        assert!(name_component("trail.").is_err());

        let dir = tempfile::tempdir().unwrap();
        let root = canonical(dir.path()).unwrap();
        let note = root.join("note.md");
        fs::write(&note, "hello").unwrap();
        let renamed =
            tauri::async_runtime::block_on(workspace_rename(root.clone(), note, "Note.md".into()))
                .unwrap();
        assert_eq!(renamed.file_name().unwrap(), "Note.md");
    }
}
