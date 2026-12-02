use crate::{
    document_bytes::{decode, encode, hash},
    store::{Store, atomic_write, err},
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::State;

static LOCK: Mutex<()> = Mutex::new(());
const MAX_ENTRIES: usize = 24;
const MAX_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    id: String,
    time: u64,
    bytes: u64,
    version: String,
}

fn folder(document: &str) -> String {
    // Android 文件选择器与工作区给同一文档不同形式的 URI。
    let key = if document.starts_with("content://") {
        document
            .split_once("/tree/")
            .and_then(|(provider, tree)| {
                tree.split_once("/document/")
                    .map(|(_, id)| format!("{provider}/document/{id}"))
            })
            .unwrap_or_else(|| document.to_owned())
    } else {
        document.to_owned()
    };
    format!("document-history/{}", hash(key.as_bytes()))
}

pub fn remember(store: &Store, document: &str, bytes: &[u8]) -> Result<(), String> {
    let _guard = LOCK.lock().map_err(err)?;
    let directory = folder(document);
    let index = format!("{directory}/index.json");
    let mut entries: Vec<Entry> = store.read(&index)?;
    let version = hash(bytes);
    if entries
        .first()
        .is_some_and(|entry| entry.version == version)
    {
        return Ok(());
    }
    if bytes.len() as u64 > MAX_BYTES {
        return Ok(());
    }
    let id = uuid::Uuid::new_v4().to_string();
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(err)?
        .as_millis() as u64;
    let path = store.0.join(&directory);
    fs::create_dir_all(&path).map_err(err)?;
    let revision = path.join(&id);
    atomic_write(&revision, bytes).map_err(err)?;
    entries.insert(
        0,
        Entry {
            id,
            time,
            bytes: bytes.len() as u64,
            version,
        },
    );
    let mut size = 0;
    let keep = entries
        .iter()
        .take(MAX_ENTRIES)
        .take_while(|entry| {
            size += entry.bytes;
            size <= MAX_BYTES
        })
        .count();
    let old = entries.split_off(keep);
    if let Err(error) = store.write(&index, &entries) {
        let _ = fs::remove_file(revision);
        return Err(error);
    }
    // 索引先原子更新，再清理过期文件，读者始终能看到完整版本。
    for entry in old {
        let _ = fs::remove_file(path.join(entry.id));
    }
    Ok(())
}

#[tauri::command]
pub async fn document_history_list(
    document: String,
    store: State<'_, Store>,
) -> Result<Vec<Entry>, String> {
    store.read(&format!("{}/index.json", folder(&document)))
}

#[tauri::command]
pub async fn document_history_read(
    document: String,
    id: String,
    store: State<'_, Store>,
) -> Result<String, String> {
    let _guard = LOCK.lock().map_err(err)?;
    let directory = folder(&document);
    let entries: Vec<Entry> = store.read(&format!("{directory}/index.json"))?;
    if uuid::Uuid::parse_str(&id).is_err() || !entries.iter().any(|entry| entry.id == id) {
        return Err("该版本已超过保留范围，请重新打开文档历史".into());
    }
    let (text, _) = decode(fs::read(store.0.join(directory).join(id)).map_err(err)?)?;
    Ok(text)
}

#[tauri::command]
pub async fn document_history_keep(
    document: String,
    text: String,
    store: State<'_, Store>,
) -> Result<(), String> {
    if text.len() as u64 > MAX_BYTES {
        return Err("当前稿过大，无法保留到本地历史".into());
    }
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || remember(&store, &document, &encode(&text, false)))
        .await
        .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn android_uri_forms_share_a_history_and_expired_versions_are_removed() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store(dir.path().to_owned());
        let standalone = "content://fixture/document/notes%3AOne.md";
        let tree = "content://fixture/tree/notes/document/notes%3AOne.md";
        assert_eq!(folder(standalone), folder(tree));
        for value in 0..=MAX_ENTRIES {
            remember(&store, tree, value.to_string().as_bytes()).unwrap();
        }
        remember(&store, standalone, MAX_ENTRIES.to_string().as_bytes()).unwrap();
        let directory = folder(tree);
        let entries: Vec<Entry> = store.read(&format!("{directory}/index.json")).unwrap();
        assert_eq!(entries.len(), MAX_ENTRIES);
        assert_eq!(
            fs::read_dir(store.0.join(&directory)).unwrap().count(),
            MAX_ENTRIES + 1
        );
        assert_eq!(
            fs::read(store.0.join(directory).join(&entries[0].id)).unwrap(),
            MAX_ENTRIES.to_string().into_bytes()
        );
    }
}
