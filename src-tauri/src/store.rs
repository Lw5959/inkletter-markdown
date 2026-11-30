use serde::{Serialize, de::DeserializeOwned};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

#[derive(Clone)]
pub struct Store(pub PathBuf);

impl Store {
    pub fn read<T: DeserializeOwned + Default>(&self, name: &str) -> Result<T, String> {
        match fs::read(self.0.join(name)) {
            Ok(data) => serde_json::from_slice(&data).map_err(err),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(T::default()),
            Err(error) => Err(err(error)),
        }
    }

    pub fn write<T: Serialize>(&self, name: &str, data: &T) -> Result<(), String> {
        let path = self.0.join(name);
        fs::create_dir_all(path.parent().ok_or("缺少应用数据目录")?).map_err(err)?;
        atomic_write(&path, &serde_json::to_vec(data).map_err(err)?).map_err(err)
    }

    #[cfg(not(target_os = "android"))]
    pub fn remove(&self, name: &str) -> Result<(), String> {
        match fs::remove_file(self.0.join(name)) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(err(error)),
        }
    }
}

pub fn err(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[cfg(not(target_os = "android"))]
pub fn canonical(path: &Path) -> io::Result<PathBuf> {
    // 去除 Windows 的 extended-length 前缀，让对话框、URL 和跨进程路径一致。
    dunce::canonicalize(path)
}

pub fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("缺少父目录"))?;
    let parent = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    };
    let mut out = tempfile::NamedTempFile::new_in(parent)?;
    out.write_all(bytes)?;
    if let Ok(metadata) = fs::metadata(path) {
        out.as_file().set_permissions(metadata.permissions())?;
    }
    out.as_file().sync_all()?;
    out.persist(path)?;
    #[cfg(unix)]
    fs::File::open(parent)?.sync_all()?;
    Ok(())
}

#[cfg(not(target_os = "android"))]
fn copy_dir_recursive(source: &Path, target: &Path) -> io::Result<()> {
    fs::create_dir_all(target)?;
    #[cfg(unix)]
    if let Ok(meta) = fs::symlink_metadata(source) {
        let _ = fs::set_permissions(target, meta.permissions());
    }
    for entry in fs::read_dir(source)?.flatten() {
        let kind = entry.file_type()?;
        if kind.is_symlink() {
            continue;
        }
        let from = entry.path();
        let to = target.join(entry.file_name());
        if kind.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if kind.is_file() {
            fs::copy(&from, &to)?;
            #[cfg(unix)]
            if let Ok(meta) = fs::symlink_metadata(&from) {
                let _ = fs::set_permissions(&to, meta.permissions());
            }
        }
    }
    Ok(())
}

/// 包名迁移到 `io.inkletter.markdown` 后，首次启动时若新数据目录为空，则自动复制旧 `io.yeyu.markdown` 目录内容。
#[cfg(not(target_os = "android"))]
pub fn migrate_legacy_dir(target: &Path) {
    if target.exists() && fs::read_dir(target).is_ok_and(|mut entries| entries.next().is_some()) {
        return;
    }
    let Some(legacy) = target
        .file_name()
        .filter(|name| *name != "io.yeyu.markdown")
        .map(|_| target.with_file_name("io.yeyu.markdown"))
    else {
        return;
    };
    if !legacy.is_dir() {
        return;
    }
    let _ = copy_dir_recursive(&legacy, target);
}

#[cfg(not(target_os = "android"))]
pub fn file_name(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

#[cfg(all(test, not(target_os = "android")))]
mod tests {
    use super::*;

    #[test]
    fn migrates_legacy_app_data_dir_once_when_target_is_empty() {
        let root = tempfile::tempdir().unwrap();
        let legacy = root.path().join("io.yeyu.markdown");
        let target = root.path().join("io.inkletter.markdown");
        fs::create_dir_all(legacy.join("themes/t1")).unwrap();
        fs::write(legacy.join("settings.json"), r#"{"theme":"celadon"}"#).unwrap();
        fs::write(legacy.join("themes/t1/theme.json"), r#"{"id":"t1"}"#).unwrap();

        migrate_legacy_dir(&target);
        assert_eq!(
            fs::read_to_string(target.join("settings.json")).unwrap(),
            r#"{"theme":"celadon"}"#
        );
        assert_eq!(
            fs::read_to_string(target.join("themes/t1/theme.json")).unwrap(),
            r#"{"id":"t1"}"#
        );

        // 已有新数据时不再被旧目录覆盖。
        fs::write(target.join("settings.json"), r#"{"theme":"night"}"#).unwrap();
        migrate_legacy_dir(&target);
        assert_eq!(
            fs::read_to_string(target.join("settings.json")).unwrap(),
            r#"{"theme":"night"}"#
        );
    }
}
