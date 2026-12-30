//! Images supplied with a message, carried to whichever computer runs it.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};

pub const COUNT: usize = 4;
pub const EACH: usize = 5 * 1024 * 1024;
// The encoded turn must also fit the container's operation endpoint.
pub const TOTAL: usize = 8 * 1024 * 1024;
pub const ENCODED_TOTAL: usize = TOTAL.div_ceil(3) * 4;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Image {
    pub media_type: String,
    pub data: String,
}
impl Image {
    pub fn url(&self) -> String {
        format!("data:{};base64,{}", self.media_type, self.data)
    }
}

pub fn validate(images: &[Image]) -> Result<(), &'static str> {
    if images.len() > COUNT {
        return Err("Attach at most 4 images per message.");
    }
    let mut total = 0;
    for image in images {
        if image.data.len() > EACH.div_ceil(3) * 4 {
            return Err("Each image must be 5 MB or smaller.");
        }
        let bytes = STANDARD
            .decode(&image.data)
            .map_err(|_| "An image could not be read. Copy it again.")?;
        if bytes.len() > EACH {
            return Err("Each image must be 5 MB or smaller.");
        }
        total += bytes.len();
        let recognized = match image.media_type.as_str() {
            "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
            "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
            "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
            "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
            _ => false,
        };
        if !recognized {
            return Err("Use a PNG, JPEG, GIF or WebP image.");
        }
    }
    if total > TOTAL {
        return Err("The images in a message must total 8 MB or less.");
    }
    Ok(())
}
