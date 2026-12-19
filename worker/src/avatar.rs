use image::{imageops::FilterType, DynamicImage, ImageDecoder, ImageReader, Limits};
use indexmap::IndexMap;
use reqwest::{redirect::Policy, Client};
use serde::{Deserialize, Serialize};
use std::f64::consts::PI;
use std::io::Cursor;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Semaphore;
use url::Url;

const MAX_AVATAR_BYTES: usize = 2 * 1024 * 1024;
const MIN_AVATAR_DIMENSION: u32 = 4;
const MAX_AVATAR_DIMENSION: u32 = 2048;
const MAX_AVATAR_DECODE_ALLOC: u64 = 16 * 1024 * 1024;
const MAX_AVATAR_CANDIDATES: usize = 64;
const MAX_CACHE_ENTRIES: usize = 4096;
const MAX_CONCURRENT_FETCHES: usize = 8;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarCandidate {
    pub id: String,
    pub avatar_url: String,
    pub avatar_hash: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarSimilarityRequest {
    pub suspect_avatar_url: String,
    pub suspect_avatar_hash: Option<String>,
    #[serde(default)]
    pub candidates: Vec<AvatarCandidate>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarSimilarityResult {
    pub id: String,
    pub similarity: f64,
    pub dhash_similarity: f64,
    pub phash_similarity: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AvatarSimilarityResponse {
    pub results: Vec<AvatarSimilarityResult>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AvatarHash {
    pub dhash: u64,
    pub phash: u64,
}

pub fn validate_discord_avatar_url(raw: &str) -> Result<Url, &'static str> {
    let url = Url::parse(raw.trim()).map_err(|_| "invalid url")?;
    if url.scheme() != "https" {
        return Err("non-https scheme rejected");
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("url credentials rejected");
    }
    if url.port().is_some() {
        return Err("explicit port rejected");
    }
    match url.host_str() {
        Some("cdn.discordapp.com") | Some("media.discordapp.net") => Ok(url),
        _ => Err("host not in Discord CDN allowlist"),
    }
}

pub fn compute_avatar_hash(bytes: &[u8]) -> Option<AvatarHash> {
    if bytes.is_empty() || bytes.len() > MAX_AVATAR_BYTES {
        return None;
    }
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    reader.format()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_AVATAR_DIMENSION);
    limits.max_image_height = Some(MAX_AVATAR_DIMENSION);
    limits.max_alloc = Some(MAX_AVATAR_DECODE_ALLOC);
    reader.limits(limits);

    let decoder = reader.into_decoder().ok()?;
    let (w, h) = decoder.dimensions();
    if !(MIN_AVATAR_DIMENSION..=MAX_AVATAR_DIMENSION).contains(&w)
        || !(MIN_AVATAR_DIMENSION..=MAX_AVATAR_DIMENSION).contains(&h)
    {
        return None;
    }
    let img = DynamicImage::from_decoder(decoder).ok()?;

    // 32x32 grayscale for pHash + flat/solid-color guard
    let gray32 = img.resize_exact(32, 32, FilterType::Triangle).to_luma8();
    let raw32 = gray32.as_raw();
    let mean: f64 = raw32.iter().map(|&p| f64::from(p)).sum::<f64>() / 1024.0;
    let var: f64 = raw32
        .iter()
        .map(|&p| {
            let d = f64::from(p) - mean;
            d * d
        })
        .sum::<f64>()
        / 1024.0;
    if var.sqrt() < 4.0 {
        return None;
    }

    // 64-bit dHash (9x8)
    let gray9x8 = img.resize_exact(9, 8, FilterType::Triangle).to_luma8();
    let mut dhash: u64 = 0;
    for y in 0..8 {
        for x in 0..8 {
            let left = gray9x8.get_pixel(x, y)[0];
            let right = gray9x8.get_pixel(x + 1, y)[0];
            if left > right {
                dhash |= 1u64 << (y * 8 + x);
            }
        }
    }

    // 63-bit AC pHash over 32x32 -> top-left 8x8 2D DCT-II
    let mut tmp = [[0.0_f64; 32]; 8];
    for (u, tmp_row) in tmp.iter_mut().enumerate() {
        for (x, cell) in tmp_row.iter_mut().enumerate() {
            let mut sum = 0.0;
            for y in 0..32 {
                let px = f64::from(raw32[y * 32 + x]);
                sum += px * (((2 * y + 1) as f64) * (u as f64) * PI / 64.0).cos();
            }
            let alpha_u = if u == 0 {
                (1.0_f64 / 32.0).sqrt()
            } else {
                (2.0_f64 / 32.0).sqrt()
            };
            *cell = alpha_u * sum;
        }
    }

    let mut ac = Vec::with_capacity(63);
    for (u, row) in tmp.iter().enumerate() {
        for v in 0..8 {
            if u == 0 && v == 0 {
                continue;
            }
            let mut sum = 0.0;
            for (x, &val) in row.iter().enumerate() {
                sum += val * (((2 * x + 1) as f64) * (v as f64) * PI / 64.0).cos();
            }
            let alpha_v = if v == 0 {
                (1.0_f64 / 32.0).sqrt()
            } else {
                (2.0_f64 / 32.0).sqrt()
            };
            ac.push(alpha_v * sum);
        }
    }

    let mut sorted = ac.clone();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let median = sorted[sorted.len() / 2];

    let mut phash: u64 = 0;
    for (idx, &coeff) in ac.iter().enumerate() {
        if coeff > median {
            phash |= 1u64 << idx;
        }
    }

    Some(AvatarHash { dhash, phash })
}

pub fn compare_hashes(a: AvatarHash, b: AvatarHash) -> (f64, f64, f64) {
    let d_dist = (a.dhash ^ b.dhash).count_ones() as f64;
    let p_mask = (1u64 << 63) - 1;
    let p_dist = ((a.phash ^ b.phash) & p_mask).count_ones() as f64;
    let d_sim = 1.0 - (d_dist / 64.0);
    let p_sim = 1.0 - (p_dist / 63.0);
    let sim = 0.5 * d_sim + 0.5 * p_sim;
    (
        (sim * 1000.0).round() / 1000.0,
        (d_sim * 1000.0).round() / 1000.0,
        (p_sim * 1000.0).round() / 1000.0,
    )
}

pub struct AvatarEngine {
    client: Client,
    cache: Arc<Mutex<IndexMap<String, AvatarHash>>>,
    fetch_sem: Arc<Semaphore>,
}

fn is_valid_discord_avatar_hash(s: &str) -> bool {
    let hex = s.strip_prefix("a_").unwrap_or(s);
    (16..=64).contains(&hex.len()) && hex.bytes().all(|b| b.is_ascii_hexdigit())
}

impl AvatarEngine {
    pub fn new() -> Result<Self, reqwest::Error> {
        let client = Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(5))
            .user_agent(concat!("robopolice-worker/", env!("CARGO_PKG_VERSION")))
            .build()?;
        Ok(Self {
            client,
            cache: Arc::new(Mutex::new(IndexMap::new())),
            fetch_sem: Arc::new(Semaphore::new(MAX_CONCURRENT_FETCHES)),
        })
    }

    fn cache_key(url: &str, hash: Option<&str>) -> String {
        let canonical_url = Url::parse(url.trim())
            .map(|u| u.to_string())
            .unwrap_or_else(|_| url.trim().to_string());
        if let Some(h) = hash
            .map(str::trim)
            .filter(|s| is_valid_discord_avatar_hash(s))
        {
            format!("url:{canonical_url}|hash:{}", h.to_ascii_lowercase())
        } else {
            format!("url:{canonical_url}")
        }
    }

    fn get_cached(&self, key: &str) -> Option<AvatarHash> {
        let mut guard = self.cache.lock().ok()?;
        let val = guard.shift_remove(key)?;
        guard.insert(key.to_string(), val);
        Some(val)
    }

    fn put_cached(&self, key: String, val: AvatarHash) {
        if let Ok(mut guard) = self.cache.lock() {
            if guard.len() >= MAX_CACHE_ENTRIES {
                guard.shift_remove_index(0);
            }
            guard.insert(key, val);
        }
    }

    async fn fetch_and_hash(&self, raw_url: &str, hash_hint: Option<&str>) -> Option<AvatarHash> {
        let valid_url = validate_discord_avatar_url(raw_url).ok()?;
        let key = Self::cache_key(valid_url.as_str(), hash_hint);
        if let Some(cached) = self.get_cached(&key) {
            return Some(cached);
        }

        let _permit = self.fetch_sem.acquire().await.ok()?;
        if let Some(cached) = self.get_cached(&key) {
            return Some(cached);
        }

        let mut resp = self.client.get(valid_url).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        if let Some(len) = resp.content_length() {
            if len as usize > MAX_AVATAR_BYTES {
                return None;
            }
        }
        let mut buf = Vec::new();
        while let Ok(Some(chunk)) = resp.chunk().await {
            if buf.len() + chunk.len() > MAX_AVATAR_BYTES {
                return None;
            }
            buf.extend_from_slice(&chunk);
        }

        let computed = tokio::task::spawn_blocking(move || compute_avatar_hash(&buf))
            .await
            .ok()
            .flatten();

        if let Some(h) = computed {
            self.put_cached(key, h);
        }
        computed
    }

    pub async fn evaluate_avatar_similarity(
        &self,
        req: &AvatarSimilarityRequest,
    ) -> AvatarSimilarityResponse {
        let Some(susp_hash) = self
            .fetch_and_hash(&req.suspect_avatar_url, req.suspect_avatar_hash.as_deref())
            .await
        else {
            return AvatarSimilarityResponse::default();
        };

        let candidates = if req.candidates.len() > MAX_AVATAR_CANDIDATES {
            &req.candidates[..MAX_AVATAR_CANDIDATES]
        } else {
            &req.candidates
        };
        let mut handles = Vec::with_capacity(candidates.len());
        for cand in candidates {
            let cid = cand.id.clone();
            let curl = cand.avatar_url.clone();
            let chash = cand.avatar_hash.clone();
            let engine_client = self.client.clone();
            let engine_cache = Arc::clone(&self.cache);
            let engine_sem = Arc::clone(&self.fetch_sem);
            handles.push(tokio::spawn(async move {
                let helper = AvatarEngine {
                    client: engine_client,
                    cache: engine_cache,
                    fetch_sem: engine_sem,
                };
                let cand_hash = helper.fetch_and_hash(&curl, chash.as_deref()).await?;
                let (similarity, dhash_similarity, phash_similarity) =
                    compare_hashes(susp_hash, cand_hash);
                Some(AvatarSimilarityResult {
                    id: cid,
                    similarity,
                    dhash_similarity,
                    phash_similarity,
                })
            }));
        }

        let mut results = Vec::new();
        for handle in handles {
            if let Ok(Some(item)) = handle.await {
                results.push(item);
            }
        }
        AvatarSimilarityResponse { results }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageFormat, Rgb, RgbImage};

    fn synthesize_png_header(width: u32, height: u32) -> Vec<u8> {
        // Minimal PNG signature + IHDR chunk (no pixel buffer needed to test header rejection).
        // Compute CRC32 (IEEE) over "IHDR" + 13-byte IHDR payload so png crate accepts the header.
        let mut ihdr_type_and_data = Vec::with_capacity(17);
        ihdr_type_and_data.extend_from_slice(b"IHDR");
        ihdr_type_and_data.extend_from_slice(&width.to_be_bytes());
        ihdr_type_and_data.extend_from_slice(&height.to_be_bytes());
        ihdr_type_and_data.extend_from_slice(&[8, 6, 0, 0, 0]); // 8-bit RGBA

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
    fn ssrf_validator_only_allows_https_discord_cdn() {
        assert!(validate_discord_avatar_url(
            "https://cdn.discordapp.com/avatars/123456/abcdef.png?size=256"
        )
        .is_ok());
        assert!(validate_discord_avatar_url(
            "https://media.discordapp.net/avatars/123456/abcdef.webp"
        )
        .is_ok());

        assert!(validate_discord_avatar_url("http://cdn.discordapp.com/a.png").is_err());
        assert!(validate_discord_avatar_url("https://169.254.169.254/latest").is_err());
        assert!(validate_discord_avatar_url("https://evil.example.com/a.png").is_err());
        assert!(validate_discord_avatar_url("https://user:pass@cdn.discordapp.com/a.png").is_err());
        assert!(validate_discord_avatar_url("https://cdn.discordapp.com:8443/a.png").is_err());
        assert!(validate_discord_avatar_url("file:///etc/passwd").is_err());
    }

    fn make_pattern_image(tint: [i16; 3], size: u32) -> RgbImage {
        let mut img = RgbImage::new(size, size);
        for y in 0..size {
            for x in 0..size {
                let fx = x as f64 / size as f64;
                let fy = y as f64 / size as f64;
                let base = if (fx - 0.5).powi(2) + (fy - 0.38).powi(2) < 0.08 {
                    235
                } else if fx < 0.25 && fy > 0.65 {
                    30
                } else if fx > 0.7 && fy > 0.6 {
                    60
                } else {
                    ((fx * 140.0) + (fy * 70.0)) as i16
                };
                let r = (base + tint[0]).clamp(0, 255) as u8;
                let g = (base + tint[1]).clamp(0, 255) as u8;
                let b = (base + tint[2]).clamp(0, 255) as u8;
                img.put_pixel(x, y, Rgb([r, g, b]));
            }
        }
        img
    }

    fn encode_image(img: &RgbImage, fmt: ImageFormat) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(img.clone())
            .write_to(&mut buf, fmt)
            .unwrap();
        buf.into_inner()
    }

    #[test]
    fn reencoded_and_color_shifted_avatars_match_strongly() {
        let orig = make_pattern_image([0, 0, 0], 128);
        let shifted = make_pattern_image([25, -10, -20], 96);

        let png_bytes = encode_image(&orig, ImageFormat::Png);
        let jpg_bytes = encode_image(&shifted, ImageFormat::Jpeg);

        let h1 = compute_avatar_hash(&png_bytes).expect("orig hash");
        let h2 = compute_avatar_hash(&jpg_bytes).expect("shifted hash");
        let (sim, _, _) = compare_hashes(h1, h2);
        assert!(sim >= 0.90, "expected sim >= 0.90, got {sim}");
    }

    #[test]
    fn distinct_avatars_do_not_match() {
        let a = make_pattern_image([0, 0, 0], 128);
        let mut b = RgbImage::new(128, 128);
        for y in 0..128 {
            for x in 0..128 {
                let v = if ((x / 16) + (y / 16)) % 2 == 0 {
                    240
                } else {
                    15
                };
                b.put_pixel(x, y, Rgb([v, v, v]));
            }
        }

        let ha = compute_avatar_hash(&encode_image(&a, ImageFormat::Png)).unwrap();
        let hb = compute_avatar_hash(&encode_image(&b, ImageFormat::Png)).unwrap();
        let (sim, _, _) = compare_hashes(ha, hb);
        assert!(sim < 0.75, "expected distinct sim < 0.75, got {sim}");
    }

    #[test]
    fn solid_color_avatar_returns_none() {
        let mut solid = RgbImage::new(64, 64);
        for p in solid.pixels_mut() {
            *p = Rgb([120, 120, 120]);
        }
        let bytes = encode_image(&solid, ImageFormat::Png);
        assert!(compute_avatar_hash(&bytes).is_none());
    }

    #[test]
    fn oversized_and_undersized_avatar_dimensions_are_rejected() {
        // Synthesized 20_000 x 20_000 PNG bomb header must fail before pixel buffer allocation.
        let bomb_hdr = synthesize_png_header(20_000, 20_000);
        assert!(compute_avatar_hash(&bomb_hdr).is_none());

        // Real valid PNG exceeding 2048px on one axis (2049 x 16) must also be rejected cleanly.
        let wide = RgbImage::from_fn(2049, 16, |x, y| Rgb([(x % 251) as u8, (y * 13) as u8, 90]));
        let wide_png = encode_image(&wide, ImageFormat::Png);
        assert!(compute_avatar_hash(&wide_png).is_none());

        // Undersized (< 4x4) avatar must be rejected.
        let tiny = RgbImage::from_fn(3, 3, |x, y| Rgb([(x * 80) as u8, (y * 80) as u8, 0]));
        let tiny_png = encode_image(&tiny, ImageFormat::Png);
        assert!(compute_avatar_hash(&tiny_png).is_none());
    }

    #[test]
    fn cache_key_isolates_urls_and_rejects_invalid_hash_hints() {
        let url_a = "https://cdn.discordapp.com/avatars/111111111111111111/aaaa.png?size=256";
        let url_b = "https://cdn.discordapp.com/avatars/222222222222222222/bbbb.png?size=256";
        let valid_hash = "0123456789abcdef0123456789abcdef";
        let valid_anim = "a_0123456789ABCDEF0123456789abcdef";

        // Fake short/malformed hash hint ("deadbeef") is ignored and cannot collide across URLs.
        assert_eq!(
            AvatarEngine::cache_key(url_a, Some("deadbeef")),
            AvatarEngine::cache_key(url_a, None)
        );
        assert_ne!(
            AvatarEngine::cache_key(url_a, Some("deadbeef")),
            AvatarEngine::cache_key(url_b, Some("deadbeef"))
        );

        // Even with an identical valid 32-hex Discord hash hint, distinct URLs never share a cache key.
        assert_ne!(
            AvatarEngine::cache_key(url_a, Some(valid_hash)),
            AvatarEngine::cache_key(url_b, Some(valid_hash))
        );

        // Valid animated Discord avatar hashes are accepted and hex case-normalized.
        let key_anim = AvatarEngine::cache_key(url_a, Some(valid_anim));
        assert!(key_anim.contains("|hash:a_0123456789abcdef0123456789abcdef"));
        assert!(!is_valid_discord_avatar_hash("deadbeef"));
        assert!(!is_valid_discord_avatar_hash("a_1234567890abcdef_extra"));
        assert!(!is_valid_discord_avatar_hash(&"f".repeat(65)));
        assert!(is_valid_discord_avatar_hash(valid_hash));
        assert!(is_valid_discord_avatar_hash(valid_anim));
    }
}
