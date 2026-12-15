use crate::{
    store::{canonical, err, file_name},
    themes::data_uri,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

fn resolved(document: &Path, image: &Path) -> Result<PathBuf, String> {
    let folder = document.parent().ok_or("文档缺少所在目录")?;
    canonical(&if image.is_absolute() {
        image.to_owned()
    } else {
        folder.join(image)
    })
    .map_err(err)
}

pub(crate) fn image_mime(path: &Path) -> Option<&'static str> {
    mime_guess::from_path(path)
        .first_raw()
        .filter(|mime| mime.starts_with("image/"))
}

#[tauri::command]
pub async fn image_data(document: PathBuf, image: PathBuf) -> Result<String, String> {
    data_uri(&resolved(&document, &image)?, false)
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn clipboard_write_image(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSPasteboard, NSPasteboardTypePNG};
    use objc2_foundation::{NSData, NSDictionary};

    // 原生菜单触发的复制不依赖 WebKit 的用户手势授权，剪贴板中只放 PNG 二进制。
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("未收到图片数据".into());
    };
    let mut data = NSData::with_bytes(bytes);
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let bitmap = NSBitmapImageRep::imageRepWithData(&data).ok_or("无法读取图片")?;
        data = unsafe {
            bitmap.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new())
        }.ok_or("无法转换图片")?;
    }
    let board = NSPasteboard::generalPasteboard();
    board.clearContents();
    if !board.setData_forType(Some(&data), unsafe { NSPasteboardTypePNG }) {
        return Err("无法写入系统剪贴板".into());
    }
    Ok(())
}

fn media_subdir(document: &Path) -> Result<String, String> {
    let label = document
        .file_stem()
        .ok_or("请先保存文档")?
        .to_string_lossy();
    Ok(format!("{label}.assets"))
}

fn media_folder(document: &Path, subdir: &str) -> Result<PathBuf, String> {
    if subdir.is_empty()
        || Path::new(subdir)
            .components()
            .any(|component| !matches!(component, std::path::Component::Normal(_)))
    {
        return Err("图片目录名称无效".into());
    }
    let folder = canonical(document.parent().ok_or("文档缺少所在目录")?).map_err(err)?;
    let assets = folder.join(subdir);
    if let Ok(meta) = fs::symlink_metadata(&assets)
        && meta.file_type().is_symlink()
    {
        return Err("图片目录不能为符号链接".into());
    }
    fs::create_dir_all(&assets).map_err(err)?;
    let assets = canonical(&assets).map_err(err)?;
    if !assets.starts_with(&folder) {
        return Err("图片目录指向文档目录之外".into());
    }
    Ok(assets)
}

fn media_copy(document: &Path, name: &str, bytes: &[u8]) -> Result<String, String> {
    let subdir = media_subdir(document)?;
    let assets = media_folder(document, &subdir)?;
    let file = Path::new(name);
    if image_mime(file).is_none() {
        return Err("文件缺少受支持的图片扩展名".into());
    }
    let name = file_name(file);
    let mut tmp = tempfile::NamedTempFile::new_in(&assets).map_err(err)?;
    tmp.write_all(bytes).map_err(err)?;
    tmp.as_file().sync_all().map_err(err)?;
    let dest = assets.join(&name);
    if fs::read(&dest).is_ok_and(|data| data == bytes) {
        return Ok(format!("{subdir}/{name}"));
    }
    let name = if dest.symlink_metadata().is_ok() {
        format!("{}-{name}", uuid::Uuid::new_v4().simple())
    } else {
        name
    };
    tmp.persist_noclobber(assets.join(&name)).map_err(err)?;
    Ok(format!("{subdir}/{name}"))
}

#[tauri::command]
pub async fn image_insert(document: PathBuf, name: String, data: String) -> Result<String, String> {
    let bytes = STANDARD.decode(data).map_err(err)?;
    media_copy(&document, &name, &bytes)
}

#[derive(Serialize)]
pub struct Relocated {
    path: String,
    original: Option<PathBuf>,
}

const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;

#[tauri::command]
pub async fn image_copy(document: PathBuf, image: PathBuf) -> Result<Relocated, String> {
    copy_between(&document, &document, &image)
}

fn copy_between(document: &Path, destination: &Path, image: &Path) -> Result<Relocated, String> {
    let source = resolved(document, image)?;
    if image_mime(&source).is_none() {
        return Err("文件缺少受支持的图片扩展名".into());
    }
    let meta = fs::metadata(&source).map_err(err)?;
    if !meta.is_file() {
        return Err("图片需要是受支持类型的本地文件".into());
    }
    if meta.len() > MAX_IMAGE_BYTES {
        return Err("图片文件超过 32 MiB 上限".into());
    }
    let bytes = fs::read(&source).map_err(err)?;
    let path = media_copy(destination, &file_name(&source), &bytes)?;
    let destination = resolved(destination, Path::new(&path))?;
    let original = (source != destination).then_some(source);
    Ok(Relocated { path, original })
}

#[tauri::command]
pub async fn image_copy_for_document(document: PathBuf, destination: PathBuf, image: PathBuf) -> Result<Relocated, String> {
    tauri::async_runtime::spawn_blocking(move || copy_between(&document, &destination, &image))
        .await
        .map_err(err)?
}

#[derive(Serialize)]
pub struct ImageFingerprint {
    digest: String,
    extension: String,
}

fn image_file(path: &Path) -> Result<(fs::File, String), String> {
    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if image_mime(path).is_none() || !fs::metadata(path).map_err(err)?.is_file() {
        return Err("图片需要是受支持类型的本地文件".into());
    }
    let extension = match extension.as_str() {
        "jpeg" => "jpg".into(),
        "tif" => "tiff".into(),
        _ => extension,
    };
    Ok((fs::File::open(path).map_err(err)?, extension))
}

fn digest(reader: impl std::io::Read) -> Result<String, String> {
    Ok(blake3::Hasher::new()
        .update_reader(reader)
        .map_err(err)?
        .finalize()
        .to_hex()
        .to_string())
}

#[tauri::command]
pub async fn image_fingerprints(
    document: PathBuf,
    images: Vec<PathBuf>,
) -> Result<Vec<Result<ImageFingerprint, String>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        images
            .into_iter()
            .map(|image| {
                let (file, extension) = image_file(&resolved(&document, &image)?)?;
                Ok(ImageFingerprint {
                    digest: digest(file)?,
                    extension,
                })
            })
            .collect()
    })
    .await
    .map_err(err)
}

#[derive(Deserialize)]
pub struct PlannedImage {
    image: PathBuf,
    name: String,
    digest: String,
}

fn collect_images(document: &Path, copies: Vec<PlannedImage>) -> Result<(), String> {
    let subdir = media_subdir(document)?;
    let mut staged = Vec::new();
    let mut destinations = std::collections::HashMap::new();
    let assets = media_folder(document, &subdir)?;
    for item in copies {
        let (mut source, extension) = image_file(&resolved(document, &item.image)?)?;
        let filename = item
            .name
            .strip_suffix(&format!(".{extension}"))
            .ok_or("整理后的图片扩展名须与原图一致")?;
        // 插件只提议文件名。宿主把名称、目录及写入范围限制在本文的资源文件夹内。
        if filename.is_empty()
            || filename.len() > 100
            || !filename.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_')
            })
        {
            return Err("插件返回了无效的图片文件名".into());
        }
        if let Some(previous) = destinations.insert(item.name.clone(), item.digest.clone()) {
            if previous != item.digest {
                return Err("不同图片使用了同一个目标文件名".into());
            }
            if digest(source)? != item.digest {
                return Err("原图已变化，请重新预览".into());
            }
            continue;
        }
        let target = assets.join(&item.name);
        match fs::symlink_metadata(&target) {
            Ok(existing) => {
                if !existing.is_file()
                    || digest(fs::File::open(&target).map_err(err)?)? != item.digest
                {
                    return Err(format!("资源目录已有同名文件 {}", item.name));
                }
                if digest(source)? != item.digest {
                    return Err("原图已变化，请重新预览".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // 提交前准备所有副本并核对预览中的内容。目标文件始终采用不覆盖写入。
                let mut temp = tempfile::NamedTempFile::new_in(&assets).map_err(err)?;
                std::io::copy(&mut source, &mut temp).map_err(err)?;
                if digest(temp.reopen().map_err(err)?)? != item.digest {
                    return Err("原图已变化，请重新预览".into());
                }
                temp.as_file().sync_all().map_err(err)?;
                staged.push((temp, target));
            }
            Err(error) => return Err(err(error)),
        }
    }
    for (temp, path) in staged {
        temp.persist_noclobber(path).map_err(err)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn image_collect(document: PathBuf, copies: Vec<PlannedImage>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || collect_images(&document, copies))
        .await
        .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_collection_reuses_equal_content_and_refuses_changed_sources() {
        let folder = tempfile::tempdir().unwrap();
        let document = folder.path().join("使用手册.md");
        let source = folder.path().join("原图.JPG");
        let duplicate = folder.path().join("副本.jpeg");
        let target = folder.path().join("使用手册.assets/image-01.jpg");
        let data = include_bytes!("../../assets/app-icon.png");
        let expected = digest(&data[..]).unwrap();
        fs::write(&source, data).unwrap();
        fs::write(&duplicate, data).unwrap();
        let copies = || {
            vec![
                PlannedImage {
                    image: source.clone(),
                    name: "image-01.jpg".into(),
                    digest: expected.clone(),
                },
                PlannedImage {
                    image: duplicate.clone(),
                    name: "image-01.jpg".into(),
                    digest: expected.clone(),
                },
            ]
        };
        fs::write(&duplicate, b"external change").unwrap();
        assert!(collect_images(&document, copies()).is_err());
        assert!(!target.exists());
        fs::write(&duplicate, data).unwrap();
        collect_images(&document, copies()).unwrap();
        collect_images(&document, copies()).unwrap();
        assert_eq!(fs::read(&target).unwrap(), data);
        assert_eq!(fs::read(&source).unwrap(), data);
        assert_eq!(fs::read(&duplicate).unwrap(), data);
        fs::write(&target, b"a different image").unwrap();
        assert!(collect_images(&document, copies()).is_err());
        assert_eq!(fs::read(target).unwrap(), b"a different image");
    }
}

#[tauri::command]
pub async fn image_remove(
    document: PathBuf,
    paths: Vec<PathBuf>,
    references: Vec<PathBuf>,
) -> Result<(), String> {
    let mut normalized = Vec::with_capacity(paths.len());
    for path in paths {
        if image_mime(&path).is_none() {
            return Err("只能移动图片资源".into());
        }
        // 先按同一规范化规则解析待删路径，避免符号链接或路径别名导致误删仍在引用的图片。
        if let Ok(resolved_path) = resolved(&document, &path) {
            if image_mime(&resolved_path).is_none() {
                return Err("只能移动图片资源".into());
            }
            normalized.push(resolved_path);
        }
    }
    let used: std::collections::HashSet<_> = references
        .iter()
        .filter_map(|reference| resolved(&document, reference).ok())
        .collect();
    trash::delete_all(normalized.into_iter().filter(|path| !used.contains(path))).map_err(err)
}

#[tauri::command]
pub async fn image_upload(
    document: PathBuf,
    image: PathBuf,
    endpoint: String,
    service: Option<String>,
    http: tauri::State<'_, reqwest::Client>,
) -> Result<String, String> {
    let url = crate::ai::safe_endpoint(&endpoint)?;
    let source = resolved(&document, &image)?;
    let mime = image_mime(&source).ok_or("不支持上传该文件类型")?;
    let picgo = service.as_deref() == Some("picgo");
    let request = if picgo {
        let loopback = match url.host() {
            Some(url::Host::Domain(name)) => name == "localhost",
            Some(url::Host::Ipv4(address)) => address.is_loopback(),
            Some(url::Host::Ipv6(address)) => address.is_loopback(),
            None => false,
        };
        if !loopback || url.path() != "/upload" {
            return Err("PicGo / PicList 图床须使用本机的 /upload 接口".into());
        }
        // PicGo 的本机服务按绝对路径上传，由服务使用其现有图床配置。
        http.post(url)
            .json(&serde_json::json!({ "list": [source] }))
    } else {
        let bytes = tokio::fs::read(&source).await.map_err(err)?;
        let part = reqwest::multipart::Part::bytes(bytes)
            .file_name(file_name(&source))
            .mime_str(mime)
            .map_err(err)?;
        http.post(url)
            .multipart(reqwest::multipart::Form::new().part("file", part))
    };
    let data: serde_json::Value = request
        .send()
        .await
        .map_err(|error| {
            if picgo {
                "无法连接本机图床，请打开 PicGo 或 PicList 并启用上传服务".into()
            } else {
                err(error.without_url())
            }
        })?
        .error_for_status()
        .map_err(|error| err(error.without_url()))?
        .json()
        .await
        .map_err(err)?;
    let link = if picgo {
        if data["success"].as_bool() != Some(true) {
            return Err("本机图床上传失败，请查看 PicGo 或 PicList 的上传日志".into());
        }
        data["result"][0]
            .as_str()
            .ok_or("本机图床没有返回图片地址")?
    } else {
        data["url"]
            .as_str()
            .ok_or("接口应返回包含 url 字段的 JSON")?
    };
    let parsed = reqwest::Url::parse(link).map_err(err)?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("上传接口返回了不受支持的图片地址".into());
    }
    Ok(parsed.to_string())
}
