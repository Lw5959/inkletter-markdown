use super::{Message, Protocol, config::Target};
#[cfg(not(target_os = "android"))]
use crate::store::file_name;
use crate::{document_bytes::decode, store::err};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::Read;
#[cfg(not(target_os = "android"))]
use std::{fs::File, path::PathBuf};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputFile {
    name: String,
    media_type: String,
    data: String,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Attachment {
    Text { name: String, text: String },
    Binary(InputFile),
}

pub(crate) fn read(name: String, mut reader: impl Read) -> Result<Attachment, String> {
    let mut bytes = Vec::new();
    reader.read_to_end(&mut bytes).map_err(err)?;
    let media_type = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if bytes.starts_with(b"%PDF-") {
        Some("application/pdf")
    } else if bytes.starts_with(b"PK\x03\x04") {
        match name
            .rsplit('.')
            .next()
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("docx") => {
                Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document")
            }
            Some("xlsx") => {
                Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
            }
            Some("pptx") => {
                Some("application/vnd.openxmlformats-officedocument.presentationml.presentation")
            }
            _ => None,
        }
    } else {
        None
    };
    if let Some(media_type) = media_type {
        return Ok(Attachment::Binary(InputFile {
            name,
            media_type: media_type.into(),
            data: STANDARD.encode(bytes),
        }));
    }
    let text = decode(bytes)
        .ok()
        .map(|(text, _)| text)
        .filter(|text| !text.contains('\0'))
        .ok_or_else(|| {
            format!("无法读取「{name}」，请选择 UTF-8 文本、常见图片、PDF 或 Office 文档")
        })?;
    if text.trim().is_empty() {
        return Err(format!("「{name}」没有可读内容"));
    }
    Ok(Attachment::Text { name, text })
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn ai_read_attachment(path: PathBuf) -> Result<Attachment, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = file_name(&path);
        if !path.metadata().is_ok_and(|info| info.is_file()) {
            return Err(format!("无法读取「{name}」，请选择文件"));
        }
        read(
            name.clone(),
            File::open(path).map_err(|_| format!("无法打开「{name}」"))?,
        )
    })
    .await
    .map_err(err)?
}

impl InputFile {
    pub(super) fn part(&self, protocol: Protocol) -> Value {
        let data_url = || format!("data:{};base64,{}", self.media_type, self.data);
        let source =
            || json!({ "type": "base64", "media_type": self.media_type, "data": self.data });
        match (protocol, self.media_type.starts_with("image/")) {
            (Protocol::Chat, true) => {
                json!({"type": "image_url", "image_url": {"url": data_url()}})
            }
            (Protocol::Responses, true) => json!({"type": "input_image", "image_url": data_url()}),
            (Protocol::Anthropic, true) => json!({"type": "image", "source": source()}),
            (Protocol::Chat, false) => {
                json!({"type": "file", "file": {"filename": self.name, "file_data": data_url()}})
            }
            (Protocol::Responses, false) => {
                json!({"type": "input_file", "filename": self.name, "file_data": data_url()})
            }
            (Protocol::Anthropic, false) => {
                json!({"type": "document", "title": self.name, "source": source()})
            }
        }
    }
}

pub(super) fn validate(messages: &[Message], target: &Target) -> Result<(), String> {
    let mut count = 0;
    for message in messages {
        for file in &message.files {
            if message.role != "user" || file.name.trim().is_empty() || file.data.is_empty() {
                return Err("附件需要随用户消息发送".into());
            }
            count += 1;
            if count > 8 {
                return Err("附件过多，请移除部分附件".into());
            }
            match file.media_type.as_str() {
                "image/png" | "image/jpeg" | "image/gif" | "image/webp" => {
                    match target.accepts_image(&file.media_type) {
                        Some(true) => {}
                        Some(false) => {
                            return Err(format!(
                                "当前模型不支持「{}」的图片格式，请切换模型或更换图片",
                                file.name
                            ));
                        }
                        None => {
                            return Err(
                                "当前模型的图片能力尚未确认，请在模型配置中获取规格或设置图片输入"
                                    .into(),
                            );
                        }
                    }
                }
                "application/pdf" => {}
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
                    if target.protocol == Protocol::Responses => {}
                _ => {
                    return Err(format!(
                        "当前模型接口无法接收「{}」，请使用 Responses 接口或添加文本版",
                        file.name
                    ));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_protocol_uses_its_native_image_part_and_checks_the_model() {
        let Attachment::Binary(file) =
            read("截图".into(), &b"\x89PNG\r\n\x1a\nfixture"[..]).unwrap()
        else {
            panic!("应识别 PNG 文件头");
        };
        assert_eq!(
            file.part(Protocol::Chat)["image_url"]["url"],
            format!("data:image/png;base64,{}", file.data)
        );
        assert_eq!(file.part(Protocol::Responses)["type"], "input_image");
        assert_eq!(
            file.part(Protocol::Anthropic)["source"]["media_type"],
            "image/png"
        );
        let messages = [Message {
            role: "user".into(),
            text: "读图片".into(),
            files: vec![file],
        }];
        assert!(validate(&messages, &Target::default()).is_err());
        assert!(
            validate(
                &messages,
                &Target {
                    input_modalities: Some(vec!["image/jpeg".into()]),
                    ..Default::default()
                }
            )
            .is_err()
        );
        assert!(
            validate(
                &messages,
                &Target {
                    input_modalities: Some(vec!["image/png".into()]),
                    ..Default::default()
                }
            )
            .is_ok()
        );
        assert!(
            validate(
                &messages,
                &Target {
                    image_input: Some(false),
                    input_modalities: Some(vec!["image/png".into()]),
                    ..Default::default()
                }
            )
            .is_err()
        );
    }

    #[test]
    fn allows_large_text_and_binary_attachments_without_size_limit() {
        let large_text = "a".repeat(1024 * 1024);
        let Attachment::Text { text, .. } = read("长文本.txt".into(), large_text.as_bytes()).unwrap()
        else {
            panic!("应作为文本附件读取");
        };
        assert_eq!(text.len(), large_text.len());

        let mut large_png = b"\x89PNG\r\n\x1a\n".to_vec();
        large_png.resize(4 * 1024 * 1024, 1);
        let Attachment::Binary(file) = read("大图.png".into(), large_png.as_slice()).unwrap() else {
            panic!("应作为二进制附件读取");
        };
        let target = Target {
            input_modalities: Some(vec!["image/png".into()]),
            ..Default::default()
        };
        let make_file = |index: usize| InputFile {
            name: format!("大图-{index}.png"),
            media_type: file.media_type.clone(),
            data: file.data.clone(),
        };
        let messages = [Message {
            role: "user".into(),
            text: "读大图".into(),
            files: (0..4).map(make_file).collect(),
        }];
        assert!(validate(&messages, &target).is_ok());

        let too_many = [Message {
            role: "user".into(),
            text: "读太多图".into(),
            files: (0..9).map(make_file).collect(),
        }];
        assert!(validate(&too_many, &target).is_err());
    }
}
