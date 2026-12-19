use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use image::{
    codecs::{jpeg::JpegEncoder, png::PngEncoder},
    imageops::{self, FilterType},
    metadata::Orientation,
    ColorType, DynamicImage, ImageDecoder, ImageEncoder, ImageReader, Limits, Rgb, RgbImage, Rgba,
    RgbaImage,
};
use indexmap::IndexMap;
use once_cell::sync::Lazy;
use regex::Regex;
use reqwest::{redirect::Policy, Client};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Cursor;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Semaphore;

const MAX_INPUT_PIXELS: u64 = 16_000_000;
const MAX_INPUT_DIMENSION: u32 = 8192;
const MAX_DECODE_ALLOC: u64 = 80 * 1024 * 1024;
const MAX_OUTPUT_DIMENSION: u32 = 4096;
const MAX_CROP_STRETCH: f64 = 1.6;
const JPEG_QUALITY: u8 = 85;
const FOR_REFERENCE_MAX: u32 = 1536;
const CONTACT_TILE_W: u32 = 400;
const CONTACT_TILE_H: u32 = 225;
const CONTACT_FRAME: u32 = 6;
const MAX_CONTACT_IMAGES: usize = 8;

const EMOJI_TILE: u32 = 64;
const EMOJI_MAX_BYTES: usize = 2 * 1024 * 1024;
const EMOJI_MAX_CACHE: usize = 2048;
const EMOJI_MAX_CONCURRENT_FETCHES: usize = 8;
const EMOJI_MAX_SIDE: usize = 8;
const MAX_EMOJI_GROUPS: usize = 32;
const MAX_PRELOADED_TILES: usize = 256;
const EMOJI_EDGE_OPAQUE: u8 = 128;
const EMOJI_MIN_SHARED_EDGE: f64 = 0.25;
const EMOJI_MAX_EDGE_DIFF: f64 = 48.0;

static EMOJI_ID_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\d{15,25}$").unwrap());
static NUMBERED_NAME_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^(.*?[^\d_-])[_-]?(\d+)$").unwrap());

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageProcessRequest {
    pub op: String,
    #[serde(default)]
    pub image_base64: Option<String>,
    #[serde(default)]
    pub images_base64: Vec<String>,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    #[serde(default = "default_selected")]
    pub selected: i32,
}

fn default_selected() -> i32 {
    -1
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImageProcessResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

#[derive(Debug)]
enum ImgErr {
    Invalid(String),
    Unsupported(String),
}

impl ImgErr {
    fn into_response(self) -> ImageProcessResponse {
        match self {
            ImgErr::Invalid(msg) => ImageProcessResponse {
                error: Some(msg),
                error_code: Some("invalid_image".to_string()),
                ..Default::default()
            },
            ImgErr::Unsupported(msg) => ImageProcessResponse {
                error: Some(msg),
                error_code: Some("unsupported_format".to_string()),
                ..Default::default()
            },
        }
    }
}

fn is_avif_magic(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let brand = &bytes[8..12];
    if matches!(brand, b"avif" | b"avis" | b"mif1" | b"heic" | b"heix") {
        return true;
    }
    let header_end = bytes.len().min(64);
    let mut i = 12;
    while i + 4 <= header_end {
        if matches!(&bytes[i..i + 4], b"avif" | b"avis") {
            return true;
        }
        i += 4;
    }
    false
}

fn decode_b64(raw: &str) -> Result<Vec<u8>, ImgErr> {
    BASE64
        .decode(raw.trim())
        .map_err(|e| ImgErr::Invalid(format!("invalid base64: {e}")))
}

fn swaps_dimensions(orient: Orientation) -> bool {
    matches!(
        orient,
        Orientation::Rotate90
            | Orientation::Rotate270
            | Orientation::Rotate90FlipH
            | Orientation::Rotate270FlipH
    )
}

fn image_decode_limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_alloc = Some(MAX_DECODE_ALLOC);
    limits.max_image_width = Some(MAX_INPUT_DIMENSION);
    limits.max_image_height = Some(MAX_INPUT_DIMENSION);
    limits
}

fn read_oriented_dimensions(bytes: &[u8]) -> Result<(u32, u32), ImgErr> {
    if bytes.is_empty() {
        return Err(ImgErr::Invalid("empty image".to_string()));
    }
    if is_avif_magic(bytes) {
        return Err(ImgErr::Unsupported("avif requires fallback".to_string()));
    }
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| ImgErr::Invalid(format!("format detection failed: {e}")))?;
    if reader.format().is_none() {
        return Err(ImgErr::Invalid("unrecognized image format".to_string()));
    }
    reader.limits(image_decode_limits());
    let mut decoder = reader
        .into_decoder()
        .map_err(|e| ImgErr::Invalid(format!("decoder init failed: {e}")))?;
    let (w, h) = decoder.dimensions();
    if w == 0
        || h == 0
        || w > MAX_INPUT_DIMENSION
        || h > MAX_INPUT_DIMENSION
        || u64::from(w) * u64::from(h) > MAX_INPUT_PIXELS
    {
        return Err(ImgErr::Invalid(
            "invalid or excessive image dimensions".to_string(),
        ));
    }
    let orient = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    if swaps_dimensions(orient) {
        Ok((h, w))
    } else {
        Ok((w, h))
    }
}

fn decode_oriented_image(bytes: &[u8]) -> Result<DynamicImage, ImgErr> {
    if bytes.is_empty() {
        return Err(ImgErr::Invalid("empty image".to_string()));
    }
    if is_avif_magic(bytes) {
        return Err(ImgErr::Unsupported("avif requires fallback".to_string()));
    }
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| ImgErr::Invalid(format!("format detection failed: {e}")))?;
    if reader.format().is_none() {
        return Err(ImgErr::Invalid("unrecognized image format".to_string()));
    }
    reader.limits(image_decode_limits());
    let mut decoder = reader
        .into_decoder()
        .map_err(|e| ImgErr::Invalid(format!("decoder init failed: {e}")))?;
    let (w, h) = decoder.dimensions();
    if w == 0
        || h == 0
        || w > MAX_INPUT_DIMENSION
        || h > MAX_INPUT_DIMENSION
        || u64::from(w) * u64::from(h) > MAX_INPUT_PIXELS
    {
        return Err(ImgErr::Invalid(
            "invalid or excessive image dimensions".to_string(),
        ));
    }
    let orient = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(decoder)
        .map_err(|e| ImgErr::Invalid(format!("decode failed: {e}")))?;
    img.apply_orientation(orient);
    Ok(img)
}

fn flatten_rgba_onto_white(rgba: &RgbaImage) -> RgbImage {
    let (w, h) = rgba.dimensions();
    let mut rgb = RgbImage::new(w, h);
    for (dst, src) in rgb.pixels_mut().zip(rgba.pixels()) {
        let a = u32::from(src[3]);
        if a == 255 {
            *dst = Rgb([src[0], src[1], src[2]]);
        } else if a == 0 {
            *dst = Rgb([255, 255, 255]);
        } else {
            let inv = 255 - a;
            let r = ((u32::from(src[0]) * a + 255 * inv + 127) / 255) as u8;
            let g = ((u32::from(src[1]) * a + 255 * inv + 127) / 255) as u8;
            let b = ((u32::from(src[2]) * a + 255 * inv + 127) / 255) as u8;
            *dst = Rgb([r, g, b]);
        }
    }
    rgb
}

fn flatten_onto_white(img: DynamicImage) -> RgbImage {
    match img {
        DynamicImage::ImageRgb8(rgb) => rgb,
        DynamicImage::ImageRgba8(rgba) => flatten_rgba_onto_white(&rgba),
        other if !other.color().has_alpha() => other.into_rgb8(),
        other => {
            let rgba = other.into_rgba8();
            flatten_rgba_onto_white(&rgba)
        }
    }
}

fn encode_jpeg_rgb(rgb: &RgbImage) -> Result<Vec<u8>, ImgErr> {
    let mut out = Vec::with_capacity((rgb.width() * rgb.height() / 4) as usize);
    let encoder = JpegEncoder::new_with_quality(&mut out, JPEG_QUALITY);
    encoder
        .write_image(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            ColorType::Rgb8.into(),
        )
        .map_err(|e| ImgErr::Invalid(format!("jpeg encode failed: {e}")))?;
    Ok(out)
}

fn encode_png_rgba(rgba: &RgbaImage) -> Result<Vec<u8>, ImgErr> {
    let mut out = Vec::with_capacity((rgba.width() * rgba.height()) as usize);
    let encoder = PngEncoder::new(&mut out);
    encoder
        .write_image(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            ColorType::Rgba8.into(),
        )
        .map_err(|e| ImgErr::Invalid(format!("png encode failed: {e}")))?;
    Ok(out)
}

/// Computes attention/saliency crop window matching target aspect ratio `(tw, th)` using a
/// downscaled saturation + gradient + color-contrast integral image (approximates libvips attention).
fn attention_crop_rgb(rgb: &RgbImage, tw: u32, th: u32) -> RgbImage {
    let (sw, sh) = rgb.dimensions();
    if sw == 0 || sh == 0 || tw == 0 || th == 0 {
        return imageops::resize(rgb, tw.max(1), th.max(1), FilterType::Lanczos3);
    }

    let src_ratio = f64::from(sw) / f64::from(sh);
    let dst_ratio = f64::from(tw) / f64::from(th);

    let (crop_w, crop_h) = if src_ratio > dst_ratio {
        let cw = ((f64::from(sh) * dst_ratio).round() as u32).clamp(1, sw);
        (cw, sh)
    } else {
        let ch = ((f64::from(sw) / dst_ratio).round() as u32).clamp(1, sh);
        (sw, ch)
    };

    if crop_w >= sw && crop_h >= sh {
        return imageops::resize(rgb, tw, th, FilterType::Lanczos3);
    }

    // Downscale to <= 160px longest side for fast saliency scoring.
    let max_side = 160.0_f64;
    let scale = (max_side / f64::from(sw.max(sh))).min(1.0);
    let gw = ((f64::from(sw) * scale).round() as u32).max(2);
    let gh = ((f64::from(sh) * scale).round() as u32).max(2);
    let small = imageops::resize(rgb, gw, gh, FilterType::Triangle);

    let gwu = gw as usize;
    let ghu = gh as usize;
    let total_px = (gwu * ghu) as f64;
    let mut sum_r = 0.0_f64;
    let mut sum_g = 0.0_f64;
    let mut sum_b = 0.0_f64;
    let mut luma = vec![0.0_f64; gwu * ghu];
    for (idx, p) in small.pixels().enumerate() {
        let r = f64::from(p[0]);
        let g = f64::from(p[1]);
        let b = f64::from(p[2]);
        sum_r += r;
        sum_g += g;
        sum_b += b;
        luma[idx] = 0.299 * r + 0.587 * g + 0.114 * b;
    }
    let mean_r = sum_r / total_px;
    let mean_g = sum_g / total_px;
    let mean_b = sum_b / total_px;

    // Build 2D summed-area table (stride = gwu + 1).
    let stride = gwu + 1;
    let mut sat = vec![0.0_f64; (ghu + 1) * stride];
    for y in 0..ghu {
        let mut row_acc = 0.0_f64;
        for x in 0..gwu {
            let p = small.get_pixel(x as u32, y as u32);
            let r = f64::from(p[0]);
            let g = f64::from(p[1]);
            let b = f64::from(p[2]);
            let max_c = r.max(g).max(b);
            let min_c = r.min(g).min(b);
            let chroma = max_c - min_c;
            let color_dist = ((r - mean_r).abs() + (g - mean_g).abs() + (b - mean_b).abs()) / 3.0;
            let idx = y * gwu + x;
            let gx = if x + 1 < gwu {
                (luma[idx + 1] - luma[idx]).abs()
            } else {
                0.0
            };
            let gy = if y + 1 < ghu {
                (luma[idx + gwu] - luma[idx]).abs()
            } else {
                0.0
            };
            let energy = chroma * 1.4 + (gx + gy) * 1.1 + color_dist * 0.7;
            row_acc += energy;
            sat[(y + 1) * stride + (x + 1)] = sat[y * stride + (x + 1)] + row_acc;
        }
    }

    let win_w = (((f64::from(crop_w) / f64::from(sw)) * gwu as f64).round() as usize).clamp(1, gwu);
    let win_h = (((f64::from(crop_h) / f64::from(sh)) * ghu as f64).round() as usize).clamp(1, ghu);
    let max_x = gwu - win_w;
    let max_y = ghu - win_h;

    let mut best_x = max_x / 2;
    let mut best_y = max_y / 2;
    let mut best_score = f64::NEG_INFINITY;
    let center_x = max_x as f64 / 2.0;
    let center_y = max_y as f64 / 2.0;

    for y in 0..=max_y {
        let y2 = y + win_h;
        for x in 0..=max_x {
            let x2 = x + win_w;
            let area_sum = sat[y2 * stride + x2] - sat[y * stride + x2] - sat[y2 * stride + x]
                + sat[y * stride + x];
            let dx = if max_x > 0 {
                (x as f64 - center_x).abs() / max_x as f64
            } else {
                0.0
            };
            let dy = if max_y > 0 {
                (y as f64 - center_y).abs() / max_y as f64
            } else {
                0.0
            };
            // Gentle tie-breaker towards center when saliency is uniform.
            let score = area_sum - 0.01 * (dx + dy);
            if score > best_score {
                best_score = score;
                best_x = x;
                best_y = y;
            }
        }
    }

    let src_x = if max_x > 0 {
        ((best_x as f64 / max_x as f64) * f64::from(sw - crop_w)).round() as u32
    } else {
        0
    };
    let src_y = if max_y > 0 {
        ((best_y as f64 / max_y as f64) * f64::from(sh - crop_h)).round() as u32
    } else {
        0
    };

    let cropped = imageops::crop_imm(
        rgb,
        src_x.min(sw - crop_w),
        src_y.min(sh - crop_h),
        crop_w,
        crop_h,
    );
    imageops::resize(&*cropped, tw, th, FilterType::Lanczos3)
}

fn center_cover_box(sw: u32, sh: u32, tw: u32, th: u32) -> (u32, u32, u32, u32) {
    let src_ratio = f64::from(sw) / f64::from(sh);
    let dst_ratio = f64::from(tw) / f64::from(th);
    let (cw, ch) = if src_ratio > dst_ratio {
        (
            ((f64::from(sh) * dst_ratio).round() as u32).clamp(1, sw),
            sh,
        )
    } else {
        (
            sw,
            ((f64::from(sw) / dst_ratio).round() as u32).clamp(1, sh),
        )
    };
    let cx = (sw - cw) / 2;
    let cy = (sh - ch) / 2;
    (cx, cy, cw, ch)
}

fn center_cover_flattened_rgb(img: &DynamicImage, tw: u32, th: u32) -> RgbImage {
    let (sw, sh) = (img.width(), img.height());
    let (cx, cy, cw, ch) = center_cover_box(sw, sh, tw, th);
    match img {
        DynamicImage::ImageRgb8(rgb) => {
            let sub = imageops::crop_imm(rgb, cx, cy, cw, ch);
            imageops::resize(&*sub, tw, th, FilterType::Triangle)
        }
        DynamicImage::ImageRgba8(rgba) => {
            let sub = imageops::crop_imm(rgba, cx, cy, cw, ch);
            let resized = imageops::resize(&*sub, tw, th, FilterType::Triangle);
            flatten_rgba_onto_white(&resized)
        }
        other => {
            let cropped = other.crop_imm(cx, cy, cw, ch);
            let resized = cropped.resize_exact(tw, th, FilterType::Triangle);
            flatten_onto_white(resized)
        }
    }
}

fn fit_with_blur_rgb(img: &DynamicImage, tw: u32, th: u32) -> RgbImage {
    let bg_cover = center_cover_flattened_rgb(img, tw, th);
    let mut bg = imageops::fast_blur(&bg_cover, 24.0);
    drop(bg_cover);
    for p in bg.pixels_mut() {
        p[0] = (f32::from(p[0]) * 0.7).round().clamp(0.0, 255.0) as u8;
        p[1] = (f32::from(p[1]) * 0.7).round().clamp(0.0, 255.0) as u8;
        p[2] = (f32::from(p[2]) * 0.7).round().clamp(0.0, 255.0) as u8;
    }

    let (sw, sh) = (img.width(), img.height());
    let scale = (f64::from(tw) / f64::from(sw)).min(f64::from(th) / f64::from(sh));
    let fg_w = ((f64::from(sw) * scale).round() as u32).clamp(1, tw);
    let fg_h = ((f64::from(sh) * scale).round() as u32).clamp(1, th);
    let offset_x = (tw - fg_w) / 2;
    let offset_y = (th - fg_h) / 2;

    let fg_scaled = img.resize_exact(fg_w, fg_h, FilterType::Lanczos3);
    if !fg_scaled.color().has_alpha() {
        let fg_rgb = fg_scaled.into_rgb8();
        imageops::replace(&mut bg, &fg_rgb, i64::from(offset_x), i64::from(offset_y));
        return bg;
    }
    let fg_rgba = fg_scaled.into_rgba8();
    for y in 0..fg_h {
        for x in 0..fg_w {
            let src = fg_rgba.get_pixel(x, y);
            let a = u32::from(src[3]);
            let dst = bg.get_pixel_mut(offset_x + x, offset_y + y);
            if a == 255 {
                *dst = Rgb([src[0], src[1], src[2]]);
            } else if a > 0 {
                let inv = 255 - a;
                dst[0] = ((u32::from(src[0]) * a + u32::from(dst[0]) * inv + 127) / 255) as u8;
                dst[1] = ((u32::from(src[1]) * a + u32::from(dst[1]) * inv + 127) / 255) as u8;
                dst[2] = ((u32::from(src[2]) * a + u32::from(dst[2]) * inv + 127) / 255) as u8;
            }
        }
    }
    bg
}

fn for_reference_rgb(img: DynamicImage) -> RgbImage {
    let (sw, sh) = (img.width(), img.height());
    if sw <= FOR_REFERENCE_MAX && sh <= FOR_REFERENCE_MAX {
        return flatten_onto_white(img);
    }
    let scale = (f64::from(FOR_REFERENCE_MAX) / f64::from(sw))
        .min(f64::from(FOR_REFERENCE_MAX) / f64::from(sh));
    let dw = ((f64::from(sw) * scale).round() as u32).max(1);
    let dh = ((f64::from(sh) * scale).round() as u32).max(1);
    if !img.color().has_alpha() {
        return img.resize_exact(dw, dh, FilterType::Lanczos3).into_rgb8();
    }
    let rgb = flatten_onto_white(img);
    imageops::resize(&rgb, dw, dh, FilterType::Lanczos3)
}

fn build_contact_sheet(images_b64: &[String], selected: i32) -> Result<Vec<u8>, ImgErr> {
    if images_b64.is_empty() || images_b64.len() > MAX_CONTACT_IMAGES {
        return Err(ImgErr::Invalid(
            "invalid contact sheet image count".to_string(),
        ));
    }
    let inner_w = CONTACT_TILE_W - CONTACT_FRAME * 2;
    let inner_h = CONTACT_TILE_H - CONTACT_FRAME * 2;

    // Decode and downscale tiles sequentially so peak RSS per contact-sheet request never exceeds
    // a single full-resolution decoded image within the 384Mi container budget.
    let mut tiles = Vec::with_capacity(images_b64.len());
    for (i, b64) in images_b64.iter().enumerate() {
        let bytes = decode_b64(b64)?;
        let img = decode_oriented_image(&bytes)?;
        drop(bytes);
        let inner = fit_with_blur_rgb(&img, inner_w, inner_h);
        drop(img);
        let frame_color = if i as i32 == selected {
            Rgb([0xff, 0xcc, 0x00])
        } else {
            Rgb([0x20, 0x22, 0x25])
        };
        let mut tile = RgbImage::from_pixel(CONTACT_TILE_W, CONTACT_TILE_H, frame_color);
        for y in 0..inner_h {
            for x in 0..inner_w {
                tile.put_pixel(x + CONTACT_FRAME, y + CONTACT_FRAME, *inner.get_pixel(x, y));
            }
        }
        tiles.push(tile);
    }

    let cols = (tiles.len().min(2)) as u32;
    let rows = tiles.len().div_ceil(2) as u32;
    let mut canvas = RgbImage::from_pixel(
        CONTACT_TILE_W * cols,
        CONTACT_TILE_H * rows,
        Rgb([0x20, 0x22, 0x25]),
    );
    for (i, tile) in tiles.iter().enumerate() {
        let ox = ((i % 2) as u32) * CONTACT_TILE_W;
        let oy = ((i / 2) as u32) * CONTACT_TILE_H;
        for y in 0..CONTACT_TILE_H {
            for x in 0..CONTACT_TILE_W {
                canvas.put_pixel(ox + x, oy + y, *tile.get_pixel(x, y));
            }
        }
    }
    encode_jpeg_rgb(&canvas)
}

fn validate_output_dimensions(tw: u32, th: u32) -> Result<(), ImgErr> {
    if tw == 0 || th == 0 || tw > MAX_OUTPUT_DIMENSION || th > MAX_OUTPUT_DIMENSION {
        return Err(ImgErr::Invalid("invalid target size".to_string()));
    }
    Ok(())
}

pub fn process_image(req: &ImageProcessRequest) -> ImageProcessResponse {
    match req.op.as_str() {
        "default_mode" => {
            let Some(raw) = req.image_base64.as_deref() else {
                return ImgErr::Invalid("missing imageBase64".to_string()).into_response();
            };
            let (Some(tw), Some(th)) = (req.width, req.height) else {
                return ImgErr::Invalid("missing width/height".to_string()).into_response();
            };
            if let Err(e) = validate_output_dimensions(tw, th) {
                return e.into_response();
            }
            let res = decode_b64(raw).and_then(|bytes| read_oriented_dimensions(&bytes));
            match res {
                Ok((w, h)) => {
                    let ratio = (f64::from(w) / f64::from(h)) / (f64::from(tw) / f64::from(th));
                    let mode = if ratio.max(1.0 / ratio) > MAX_CROP_STRETCH {
                        "fit"
                    } else {
                        "crop"
                    };
                    ImageProcessResponse {
                        mode: Some(mode.to_string()),
                        ..Default::default()
                    }
                }
                Err(e) => e.into_response(),
            }
        }
        "crop" => {
            let Some(raw) = req.image_base64.as_deref() else {
                return ImgErr::Invalid("missing imageBase64".to_string()).into_response();
            };
            let (Some(tw), Some(th)) = (req.width, req.height) else {
                return ImgErr::Invalid("missing width/height".to_string()).into_response();
            };
            if let Err(e) = validate_output_dimensions(tw, th) {
                return e.into_response();
            }
            let res = decode_b64(raw)
                .and_then(|bytes| decode_oriented_image(&bytes))
                .and_then(|img| {
                    let rgb = flatten_onto_white(img);
                    let cropped = attention_crop_rgb(&rgb, tw, th);
                    drop(rgb);
                    encode_jpeg_rgb(&cropped)
                });
            match res {
                Ok(jpeg) => ImageProcessResponse {
                    image_base64: Some(BASE64.encode(jpeg)),
                    ..Default::default()
                },
                Err(e) => e.into_response(),
            }
        }
        "fit_blur" => {
            let Some(raw) = req.image_base64.as_deref() else {
                return ImgErr::Invalid("missing imageBase64".to_string()).into_response();
            };
            let (Some(tw), Some(th)) = (req.width, req.height) else {
                return ImgErr::Invalid("missing width/height".to_string()).into_response();
            };
            if let Err(e) = validate_output_dimensions(tw, th) {
                return e.into_response();
            }
            let res = decode_b64(raw)
                .and_then(|bytes| decode_oriented_image(&bytes))
                .and_then(|img| {
                    let out = fit_with_blur_rgb(&img, tw, th);
                    drop(img);
                    encode_jpeg_rgb(&out)
                });
            match res {
                Ok(jpeg) => ImageProcessResponse {
                    image_base64: Some(BASE64.encode(jpeg)),
                    ..Default::default()
                },
                Err(e) => e.into_response(),
            }
        }
        "for_reference" => {
            let Some(raw) = req.image_base64.as_deref() else {
                return ImgErr::Invalid("missing imageBase64".to_string()).into_response();
            };
            let res = decode_b64(raw)
                .and_then(|bytes| decode_oriented_image(&bytes))
                .and_then(|img| {
                    let out = for_reference_rgb(img);
                    encode_jpeg_rgb(&out)
                });
            match res {
                Ok(jpeg) => ImageProcessResponse {
                    image_base64: Some(BASE64.encode(jpeg)),
                    ..Default::default()
                },
                Err(e) => e.into_response(),
            }
        }
        "contact_sheet" => match build_contact_sheet(&req.images_base64, req.selected) {
            Ok(jpeg) => ImageProcessResponse {
                image_base64: Some(BASE64.encode(jpeg)),
                ..Default::default()
            },
            Err(e) => e.into_response(),
        },
        _ => ImgErr::Invalid(format!("unknown op: {}", req.op)).into_response(),
    }
}

// =============================================================================
// Combined Emoji Detection & Stitching (foreignEmojis.js offload)
// =============================================================================

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmojiRef {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub animated: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmojiGroup {
    pub rows: Vec<Vec<EmojiRef>>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmojiCombineRequest {
    #[serde(default)]
    pub groups: Vec<EmojiGroup>,
    #[serde(default = "default_max_emoji_groups")]
    pub max_groups: usize,
    #[serde(default)]
    pub preloaded_tiles: HashMap<String, String>,
}

fn default_max_emoji_groups() -> usize {
    3
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StitchedEmojiPicture {
    pub name: String,
    pub image_base64: String,
    pub mime_type: String,
    pub combined: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EmojiCombineResponse {
    pub combined_indices: Vec<usize>,
    pub pictures: Vec<StitchedEmojiPicture>,
}

#[derive(Clone, Copy)]
enum EdgeSide {
    Right,
    Below,
}

fn numbered_names(group: &EmojiGroup) -> bool {
    let mut base_names = HashSet::new();
    let mut count = 0usize;
    for row in &group.rows {
        for e in row {
            count += 1;
            let Some(caps) = NUMBERED_NAME_RE.captures(&e.name) else {
                return false;
            };
            let prefix = caps
                .get(1)
                .map(|m| m.as_str().to_lowercase())
                .unwrap_or_default();
            base_names.insert(prefix);
        }
    }
    count > 0 && base_names.len() == 1
}

fn tile_continues(a: &RgbaImage, b: &RgbaImage, side: EdgeSide) -> bool {
    let mut shared = 0u32;
    let mut diff_sum = 0.0_f64;
    for i in 0..EMOJI_TILE {
        let (pa, pb) = match side {
            EdgeSide::Right => (a.get_pixel(EMOJI_TILE - 1, i), b.get_pixel(0, i)),
            EdgeSide::Below => (a.get_pixel(i, EMOJI_TILE - 1), b.get_pixel(i, 0)),
        };
        if pa[3] < EMOJI_EDGE_OPAQUE || pb[3] < EMOJI_EDGE_OPAQUE {
            continue;
        }
        shared += 1;
        let dr = (i32::from(pa[0]) - i32::from(pb[0])).abs();
        let dg = (i32::from(pa[1]) - i32::from(pb[1])).abs();
        let db = (i32::from(pa[2]) - i32::from(pb[2])).abs();
        diff_sum += f64::from(dr + dg + db) / 3.0;
    }
    f64::from(shared) >= f64::from(EMOJI_TILE) * EMOJI_MIN_SHARED_EDGE
        && (diff_sum / f64::from(shared)) <= EMOJI_MAX_EDGE_DIFF
}

fn decode_tile_64(bytes: &[u8]) -> Option<RgbaImage> {
    let img = decode_oriented_image(bytes).ok()?;
    let (sw, sh) = (img.width(), img.height());
    let scale = (f64::from(EMOJI_TILE) / f64::from(sw)).min(f64::from(EMOJI_TILE) / f64::from(sh));
    let dw = ((f64::from(sw) * scale).round() as u32).clamp(1, EMOJI_TILE);
    let dh = ((f64::from(sh) * scale).round() as u32).clamp(1, EMOJI_TILE);
    let resized = img.resize_exact(dw, dh, FilterType::Lanczos3).into_rgba8();
    drop(img);
    let mut canvas = RgbaImage::from_pixel(EMOJI_TILE, EMOJI_TILE, Rgba([0, 0, 0, 0]));
    let ox = (EMOJI_TILE - dw) / 2;
    let oy = (EMOJI_TILE - dh) / 2;
    imageops::overlay(&mut canvas, &resized, i64::from(ox), i64::from(oy));
    Some(canvas)
}

fn stitch_group(
    group: &EmojiGroup,
    tiles: &HashMap<String, Option<Arc<RgbaImage>>>,
) -> Option<StitchedEmojiPicture> {
    let width = group.rows.iter().map(Vec::len).max().unwrap_or(0);
    let height = group.rows.len();
    if width == 0 || height == 0 || width > EMOJI_MAX_SIDE || height > EMOJI_MAX_SIDE {
        return None;
    }
    let mut canvas = RgbaImage::from_pixel(
        (width as u32) * EMOJI_TILE,
        (height as u32) * EMOJI_TILE,
        Rgba([0, 0, 0, 0]),
    );
    let mut placed = 0usize;
    for (y, row) in group.rows.iter().enumerate() {
        for (x, e) in row.iter().enumerate() {
            if let Some(Some(tile)) = tiles.get(&e.id) {
                imageops::overlay(
                    &mut canvas,
                    tile.as_ref(),
                    i64::from((x as u32) * EMOJI_TILE),
                    i64::from((y as u32) * EMOJI_TILE),
                );
                placed += 1;
            }
        }
    }
    if placed == 0 {
        return None;
    }
    let png = encode_png_rgba(&canvas).ok()?;
    let name = group
        .rows
        .iter()
        .map(|row| {
            row.iter()
                .map(|e| format!(":{}:", e.name))
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join(" / ");
    Some(StitchedEmojiPicture {
        name,
        image_base64: BASE64.encode(png),
        mime_type: "image/png".to_string(),
        combined: true,
    })
}

pub struct EmojiCombiner {
    client: Client,
    semaphore: Arc<Semaphore>,
    cache: Arc<Mutex<IndexMap<String, Option<Arc<RgbaImage>>>>>,
}

impl EmojiCombiner {
    pub fn new() -> Result<Self, reqwest::Error> {
        let client = Client::builder()
            .timeout(Duration::from_secs(5))
            .redirect(Policy::none())
            .user_agent(concat!("robopolice-worker/", env!("CARGO_PKG_VERSION")))
            .build()?;
        Ok(Self {
            client,
            semaphore: Arc::new(Semaphore::new(EMOJI_MAX_CONCURRENT_FETCHES)),
            cache: Arc::new(Mutex::new(IndexMap::new())),
        })
    }

    fn cache_get(&self, id: &str) -> Option<Option<Arc<RgbaImage>>> {
        let mut guard = self.cache.lock().ok()?;
        let val = guard.shift_remove(id)?;
        guard.insert(id.to_string(), val.clone());
        Some(val)
    }

    fn cache_put(&self, id: String, val: Option<Arc<RgbaImage>>) {
        if let Ok(mut guard) = self.cache.lock() {
            guard.shift_remove(&id);
            if guard.len() >= EMOJI_MAX_CACHE {
                guard.shift_remove_index(0);
            }
            guard.insert(id, val);
        }
    }

    async fn fetch_tile(&self, id: &str) -> Option<Arc<RgbaImage>> {
        if !EMOJI_ID_RE.is_match(id) {
            return None;
        }
        if let Some(hit) = self.cache_get(id) {
            return hit;
        }
        let url = format!("https://cdn.discordapp.com/emojis/{id}.png?size=96");
        let _permit = self.semaphore.acquire().await.ok()?;
        if let Some(hit) = self.cache_get(id) {
            return hit;
        }
        let mut resp = match self.client.get(&url).send().await {
            Ok(r) if r.status().is_success() => r,
            _ => return None,
        };
        if let Some(len) = resp.content_length() {
            if len as usize > EMOJI_MAX_BYTES {
                return None;
            }
        }
        let mut raw = Vec::new();
        while let Ok(Some(chunk)) = resp.chunk().await {
            if raw.len() + chunk.len() > EMOJI_MAX_BYTES {
                return None;
            }
            raw.extend_from_slice(&chunk);
        }
        if raw.is_empty() {
            return None;
        }
        let tile = tokio::task::spawn_blocking(move || decode_tile_64(&raw))
            .await
            .ok()
            .flatten()
            .map(Arc::new);
        self.cache_put(id.to_string(), tile.clone());
        tile
    }

    pub async fn combine_emojis(&self, req: &EmojiCombineRequest) -> EmojiCombineResponse {
        let max_groups = req.max_groups.clamp(1, 8);
        let groups: Vec<EmojiGroup> = req.groups.iter().take(MAX_EMOJI_GROUPS).cloned().collect();
        let mut local_tiles: HashMap<String, Option<Arc<RgbaImage>>> = HashMap::new();

        // Decode any caller-provided preloaded tiles (used by unit tests / overrides), capped to
        // MAX_PRELOADED_TILES and EMOJI_MAX_BYTES.
        for (id, b64) in req.preloaded_tiles.iter().take(MAX_PRELOADED_TILES) {
            if b64.len() > EMOJI_MAX_BYTES * 2 {
                continue;
            }
            if let Ok(bytes) = decode_b64(b64) {
                if bytes.len() > EMOJI_MAX_BYTES {
                    continue;
                }
                let decoded = tokio::task::spawn_blocking(move || decode_tile_64(&bytes))
                    .await
                    .ok()
                    .flatten()
                    .map(Arc::new);
                local_tiles.insert(id.clone(), decoded);
            }
        }

        // Collect unique emoji IDs we may need to inspect/stitch across valid groups.
        let mut needed_ids: Vec<String> = Vec::new();
        let mut seen_ids: HashSet<String> = HashSet::new();
        for g in &groups {
            if g.rows.is_empty()
                || g.rows.len() > EMOJI_MAX_SIDE
                || g.rows
                    .iter()
                    .any(|r| r.is_empty() || r.len() > EMOJI_MAX_SIDE)
            {
                continue;
            }
            let unique_in_group: HashSet<&str> = g
                .rows
                .iter()
                .flat_map(|r| r.iter().map(|e| e.id.as_str()))
                .collect();
            if unique_in_group.len() <= 1 {
                continue;
            }
            for id in unique_in_group {
                if !local_tiles.contains_key(id) && seen_ids.insert(id.to_string()) {
                    needed_ids.push(id.to_string());
                }
            }
        }

        // Fetch all required uncached Discord CDN tiles concurrently.
        let mut handles = Vec::with_capacity(needed_ids.len());
        for id in needed_ids {
            let client = self.client.clone();
            let sem = Arc::clone(&self.semaphore);
            let cache = Arc::clone(&self.cache);
            handles.push(tokio::spawn(async move {
                let combiner = EmojiCombiner {
                    client,
                    semaphore: sem,
                    cache,
                };
                let tile = combiner.fetch_tile(&id).await;
                (id, tile)
            }));
        }
        for h in handles {
            if let Ok((id, tile)) = h.await {
                local_tiles.insert(id, tile);
            }
        }

        tokio::task::spawn_blocking(move || {
            let mut combined_indices = Vec::new();
            let mut pictures = Vec::new();
            for (idx, group) in groups.iter().enumerate() {
                if pictures.len() >= max_groups {
                    break;
                }
                if group.rows.is_empty()
                    || group.rows.len() > EMOJI_MAX_SIDE
                    || group
                        .rows
                        .iter()
                        .any(|r| r.is_empty() || r.len() > EMOJI_MAX_SIDE)
                {
                    continue;
                }
                let unique_ids: HashSet<&str> = group
                    .rows
                    .iter()
                    .flat_map(|r| r.iter().map(|e| e.id.as_str()))
                    .collect();
                if unique_ids.len() <= 1 {
                    continue;
                }
                let is_combined = if numbered_names(group) {
                    true
                } else {
                    let mut edges = Vec::new();
                    for (y, row) in group.rows.iter().enumerate() {
                        for (x, e) in row.iter().enumerate() {
                            if let Some(right) = row.get(x + 1) {
                                edges.push((e.id.as_str(), right.id.as_str(), EdgeSide::Right));
                            }
                            if let Some(below) = group.rows.get(y + 1).and_then(|nr| nr.get(x)) {
                                edges.push((e.id.as_str(), below.id.as_str(), EdgeSide::Below));
                            }
                        }
                    }
                    let mut carried = 0usize;
                    for (a_id, b_id, side) in &edges {
                        if let (Some(Some(ta)), Some(Some(tb))) =
                            (local_tiles.get(*a_id), local_tiles.get(*b_id))
                        {
                            if tile_continues(ta, tb, *side) {
                                carried += 1;
                            }
                        }
                    }
                    !edges.is_empty() && carried * 2 >= edges.len()
                };
                if !is_combined {
                    continue;
                }
                if let Some(pic) = stitch_group(group, &local_tiles) {
                    combined_indices.push(idx);
                    pictures.push(pic);
                }
            }
            EmojiCombineResponse {
                combined_indices,
                pictures,
            }
        })
        .await
        .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_solid_png(w: u32, h: u32, color: Rgba<u8>) -> Vec<u8> {
        let img = RgbaImage::from_pixel(w, h, color);
        encode_png_rgba(&img).unwrap()
    }

    fn make_tall_subject_near_bottom() -> Vec<u8> {
        let mut canvas = RgbaImage::from_pixel(600, 1200, Rgba([128, 128, 128, 128]));
        for y in 950..1150 {
            for x in 200..400 {
                let inner = (250..350).contains(&x) && (1000..1100).contains(&y);
                let px = if inner {
                    Rgba([0, 255, 0, 255])
                } else {
                    Rgba([255, 0, 0, 255])
                };
                canvas.put_pixel(x, y, px);
            }
        }
        encode_png_rgba(&canvas).unwrap()
    }

    #[test]
    fn crop_keeps_saliency_subject_near_bottom() {
        let src = make_tall_subject_near_bottom();
        let resp = process_image(&ImageProcessRequest {
            op: "crop".to_string(),
            image_base64: Some(BASE64.encode(src)),
            images_base64: vec![],
            width: Some(800),
            height: Some(320),
            selected: -1,
        });
        assert!(resp.error.is_none(), "unexpected error: {:?}", resp.error);
        let out_bytes = BASE64.decode(resp.image_base64.unwrap()).unwrap();
        let out = image::load_from_memory(&out_bytes).unwrap().to_rgb8();
        assert_eq!(out.dimensions(), (800, 320));
        let max_r = out.pixels().map(|p| p[0]).max().unwrap_or(0);
        let max_g = out.pixels().map(|p| p[1]).max().unwrap_or(0);
        assert!(
            max_r > 200 && max_g > 200,
            "subject should be in crop: r={max_r} g={max_g}"
        );
    }

    #[test]
    fn fit_blur_centers_poster_over_darkened_background() {
        let poster = make_solid_png(300, 600, Rgba([255, 0, 0, 255]));
        let resp = process_image(&ImageProcessRequest {
            op: "fit_blur".to_string(),
            image_base64: Some(BASE64.encode(poster)),
            images_base64: vec![],
            width: Some(800),
            height: Some(320),
            selected: -1,
        });
        assert!(resp.error.is_none());
        let out_bytes = BASE64.decode(resp.image_base64.unwrap()).unwrap();
        let out = image::load_from_memory(&out_bytes).unwrap().to_rgb8();
        assert_eq!(out.dimensions(), (800, 320));
        let center_r = out.get_pixel(400, 160)[0];
        let edge_r = out.get_pixel(5, 160)[0];
        assert!(center_r > 240, "center={center_r}");
        assert!(edge_r < 230, "edge={edge_r}");
    }

    #[test]
    fn default_mode_respects_aspect_ratio_and_rejects_invalid() {
        let wide = make_solid_png(1000, 420, Rgba([128, 128, 128, 255]));
        let r1 = process_image(&ImageProcessRequest {
            op: "default_mode".to_string(),
            image_base64: Some(BASE64.encode(wide)),
            images_base64: vec![],
            width: Some(800),
            height: Some(320),
            selected: -1,
        });
        assert_eq!(r1.mode.as_deref(), Some("crop"));

        let tall = make_solid_png(900, 1200, Rgba([128, 128, 128, 255]));
        let r2 = process_image(&ImageProcessRequest {
            op: "default_mode".to_string(),
            image_base64: Some(BASE64.encode(tall)),
            images_base64: vec![],
            width: Some(800),
            height: Some(320),
            selected: -1,
        });
        assert_eq!(r2.mode.as_deref(), Some("fit"));

        let bad = process_image(&ImageProcessRequest {
            op: "crop".to_string(),
            image_base64: Some(BASE64.encode(b"<html>not an image</html>")),
            images_base64: vec![],
            width: Some(800),
            height: Some(320),
            selected: -1,
        });
        assert_eq!(bad.error_code.as_deref(), Some("invalid_image"));
    }

    #[test]
    fn for_reference_shrinks_large_and_preserves_small() {
        let big = make_solid_png(2400, 1200, Rgba([0x12, 0x34, 0x56, 255]));
        let r_big = process_image(&ImageProcessRequest {
            op: "for_reference".to_string(),
            image_base64: Some(BASE64.encode(big)),
            images_base64: vec![],
            width: None,
            height: None,
            selected: -1,
        });
        let img_big =
            image::load_from_memory(&BASE64.decode(r_big.image_base64.unwrap()).unwrap()).unwrap();
        assert_eq!((img_big.width(), img_big.height()), (1536, 768));

        let small = make_solid_png(300, 200, Rgba([0x12, 0x34, 0x56, 255]));
        let r_small = process_image(&ImageProcessRequest {
            op: "for_reference".to_string(),
            image_base64: Some(BASE64.encode(small)),
            images_base64: vec![],
            width: None,
            height: None,
            selected: -1,
        });
        let img_small =
            image::load_from_memory(&BASE64.decode(r_small.image_base64.unwrap()).unwrap())
                .unwrap();
        assert_eq!((img_small.width(), img_small.height()), (300, 200));
    }

    #[test]
    fn contact_sheet_lays_out_two_per_row_with_yellow_frame() {
        let r = BASE64.encode(make_solid_png(320, 180, Rgba([255, 0, 0, 255])));
        let g = BASE64.encode(make_solid_png(320, 180, Rgba([0, 255, 0, 255])));
        let b = BASE64.encode(make_solid_png(320, 180, Rgba([0, 0, 255, 255])));
        let resp = process_image(&ImageProcessRequest {
            op: "contact_sheet".to_string(),
            image_base64: None,
            images_base64: vec![r, g, b],
            width: None,
            height: None,
            selected: 1,
        });
        assert!(resp.error.is_none());
        let sheet = image::load_from_memory(&BASE64.decode(resp.image_base64.unwrap()).unwrap())
            .unwrap()
            .to_rgb8();
        assert_eq!(sheet.dimensions(), (800, 450));
        assert!(sheet.get_pixel(200, 112)[0] > 200);
        assert!(sheet.get_pixel(600, 112)[1] > 200);
        assert!(sheet.get_pixel(200, 337)[2] > 200);
        let frame = sheet.get_pixel(402, 112);
        assert!(frame[0] > 200 && frame[1] > 150 && frame[2] < 80);
    }

    #[tokio::test]
    async fn emoji_combiner_detects_numbered_and_edge_continuation() {
        let combiner = EmojiCombiner::new().unwrap();
        let full_red = BASE64.encode(make_solid_png(96, 96, Rgba([255, 0, 0, 255])));
        let full_green = BASE64.encode(make_solid_png(96, 96, Rgba([0, 255, 0, 255])));
        let mut dot_img = RgbaImage::from_pixel(96, 96, Rgba([0, 0, 0, 0]));
        for y in 28..68 {
            for x in 28..68 {
                dot_img.put_pixel(x, y, Rgba([255, 0, 0, 255]));
            }
        }
        let dot_red = BASE64.encode(encode_png_rgba(&dot_img).unwrap());

        let mut preloaded = HashMap::new();
        preloaded.insert("111111111111111111".to_string(), full_red.clone());
        preloaded.insert("222222222222222222".to_string(), full_red);
        preloaded.insert("333333333333333333".to_string(), full_green);
        preloaded.insert("444444444444444444".to_string(), dot_red.clone());
        preloaded.insert("555555555555555555".to_string(), dot_red);

        let req = EmojiCombineRequest {
            groups: vec![
                // Continuous red across edge -> combined
                EmojiGroup {
                    rows: vec![vec![
                        EmojiRef {
                            id: "111111111111111111".into(),
                            name: "left".into(),
                            animated: false,
                        },
                        EmojiRef {
                            id: "222222222222222222".into(),
                            name: "right".into(),
                            animated: false,
                        },
                    ]],
                },
                // Separate dots with clear margins -> NOT combined
                EmojiGroup {
                    rows: vec![vec![
                        EmojiRef {
                            id: "444444444444444444".into(),
                            name: "kusa".into(),
                            animated: false,
                        },
                        EmojiRef {
                            id: "555555555555555555".into(),
                            name: "naki".into(),
                            animated: false,
                        },
                    ]],
                },
                // Numbered names even with different colors -> combined
                EmojiGroup {
                    rows: vec![vec![
                        EmojiRef {
                            id: "111111111111111111".into(),
                            name: "nobaman_1".into(),
                            animated: false,
                        },
                        EmojiRef {
                            id: "333333333333333333".into(),
                            name: "nobaman_2".into(),
                            animated: false,
                        },
                    ]],
                },
            ],
            max_groups: 3,
            preloaded_tiles: preloaded,
        };
        let resp = combiner.combine_emojis(&req).await;
        assert_eq!(resp.combined_indices, vec![0, 2]);
        assert_eq!(resp.pictures.len(), 2);
        assert_eq!(resp.pictures[0].name, ":left::right:");
        assert_eq!(resp.pictures[1].name, ":nobaman_1::nobaman_2:");
        let img = image::load_from_memory(&BASE64.decode(&resp.pictures[1].image_base64).unwrap())
            .unwrap()
            .to_rgba8();
        assert_eq!(img.dimensions(), (128, 64));
        assert_eq!(img.get_pixel(10, 10), &Rgba([255, 0, 0, 255]));
        assert_eq!(img.get_pixel(100, 10), &Rgba([0, 255, 0, 255]));
    }

    fn synthesize_png_header(width: u32, height: u32) -> Vec<u8> {
        let mut ihdr_type_and_data = Vec::with_capacity(17);
        ihdr_type_and_data.extend_from_slice(b"IHDR");
        ihdr_type_and_data.extend_from_slice(&width.to_be_bytes());
        ihdr_type_and_data.extend_from_slice(&height.to_be_bytes());
        ihdr_type_and_data.extend_from_slice(&[8, 6, 0, 0, 0]);

        let mut crc: u32 = 0xffff_ffff;
        for &b in &ihdr_type_and_data {
            crc ^= u32::from(b);
            for _ in 0..8 {
                crc = if crc & 1 != 0 {
                    (crc >> 1) ^ 0xedb8_8320
                } else {
                    crc >> 1
                };
            }
        }
        crc = !crc;

        let mut out = Vec::with_capacity(33);
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        out.extend_from_slice(&13u32.to_be_bytes());
        out.extend_from_slice(&ihdr_type_and_data);
        out.extend_from_slice(&crc.to_be_bytes());
        out
    }

    #[test]
    fn rejects_oversized_input_and_output_dimensions() {
        // 4100 x 4100 = 16.81 MP (> 16 MP MAX_INPUT_PIXELS), within 8192 axis limit -> rejected
        let over_16mp_b64 = BASE64.encode(synthesize_png_header(4100, 4100));
        // 8193 x 100 exceeds MAX_INPUT_DIMENSION (8192) -> rejected by ImageReader Limits
        let over_axis_b64 = BASE64.encode(synthesize_png_header(8193, 100));

        for bomb in [&over_16mp_b64, &over_axis_b64] {
            for op in ["default_mode", "crop", "fit_blur", "for_reference"] {
                let resp = process_image(&ImageProcessRequest {
                    op: op.to_string(),
                    image_base64: Some(bomb.clone()),
                    images_base64: vec![],
                    width: Some(800),
                    height: Some(320),
                    selected: -1,
                });
                assert_eq!(
                    resp.error_code.as_deref(),
                    Some("invalid_image"),
                    "expected invalid_image for op={op}"
                );
            }
        }

        // Oversized caller-requested output dimensions (> 4096) are rejected before decoding.
        let valid_b64 = BASE64.encode(make_solid_png(64, 64, Rgba([200, 100, 50, 255])));
        for (w, h) in [(4097, 320), (800, 4097), (50_000, 50_000), (0, 320)] {
            for op in ["default_mode", "crop", "fit_blur"] {
                let resp = process_image(&ImageProcessRequest {
                    op: op.to_string(),
                    image_base64: Some(valid_b64.clone()),
                    images_base64: vec![],
                    width: Some(w),
                    height: Some(h),
                    selected: -1,
                });
                assert_eq!(
                    resp.error_code.as_deref(),
                    Some("invalid_image"),
                    "expected invalid_image for op={op} ({w}x{h})"
                );
            }
        }
    }
}
