use indexmap::IndexSet;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use url::Url;

const DEFAULT_MAX_TEXT_CHARS: usize = 20_000;
const WIKI_MAX_SECTION: usize = 1500;

static RE_ENTITY: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)&(#x[0-9a-f]+|#\d+|[a-z]+);").unwrap());
static RE_TITLE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?is)<title[^>]*>([\s\S]*?)</title>").unwrap());
static RE_META_TAG: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)<meta\s[^>]*>").unwrap());
static RE_META_KEY: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"(?i)(?:property|name)\s*=\s*["']([^"']+)["']"#).unwrap());
static RE_META_CONTENT: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"(?i)content\s*=\s*["']([^"']*)["']"#).unwrap());
static RE_ALLOWED_META: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^(?:description|og:title|og:description|og:image$|twitter:image$|event:|og:start_time|og:end_time)").unwrap()
});
static RE_JSON_LD: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r#"(?is)<script[^>]*type\s*=\s*["']application/ld\+json["'][^>]*>([\s\S]*?)</script>"#,
    )
    .unwrap()
});
static RE_BLOCK_HTML: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)<br\s*/?>|</(?:p|div|li|h[1-6]|tr|section|article)>").unwrap());
static RE_BLOCK_WIKI: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)<br\s*/?>|</(?:p|div|li|h[1-6]|tr|dd|dt)>").unwrap());
static RE_TAG: Lazy<Regex> = Lazy::new(|| Regex::new(r"<[^>]+>").unwrap());
static RE_SPACES_HTML: Lazy<Regex> = Lazy::new(|| Regex::new(r"[ \t\x0c\x0b\u{00a0}]+").unwrap());
static RE_SPACES_WIKI: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"[ \t\x0c\x0b\u{00a0}\u{3000}]+").unwrap());
static RE_NEWLINES: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s*\n\s*").unwrap());

static RE_WIKI_TITLE_SUFFIX: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s*-\s*[^-]*$").unwrap());
static RE_WIKI_PARTIAL_EDIT: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"(?is)<a[^>]*title="部分編集"[\s\S]*?</a>"#).unwrap());
static RE_WIKI_IMG: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r#"(?i)<img[^>]+src="(https://image\d+\.seesaawiki\.jp/[^"]+)""#).unwrap()
});
static RE_HREF: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)href="([^"]+)""#).unwrap());
static RE_WIKI_MENUBAR: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)/d/MenuBar").unwrap());

static RE_YT_PLAYER_START: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r#"(?:var\s+ytInitialPlayerResponse|window\s*\[\s*['"]ytInitialPlayerResponse['"]\s*\]|ytInitialPlayerResponse)\s*=\s*\{"#,
    )
    .unwrap()
});
static RE_JA_LANG: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^ja(?:$|[-_])").unwrap());
static RE_SOUND_TAG: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\[(?:音楽|拍手|笑い|歓声|bgm|music|applause|laughter)\]|♪+").unwrap()
});
static RE_WHITESPACE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());
static RE_XML_TEXT: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?is)<text\b([^>]*)>([\s\S]*?)</text>").unwrap());
static RE_XML_P: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?is)<p\b([^>]*)>([\s\S]*?)</p>").unwrap());
static RE_ATTR_START: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)\bstart="([^"]+)""#).unwrap());
static RE_ATTR_DUR: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)\bdur="([^"]+)""#).unwrap());
static RE_ATTR_T: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)\bt="([^"]+)""#).unwrap());
static RE_ATTR_D: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)\bd="([^"]+)""#).unwrap());
static RE_URL: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)https?://\S+").unwrap());

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextParseRequest {
    pub op: String,
    #[serde(default)]
    pub html: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub page_url: Option<String>,
    #[serde(default)]
    pub max_chars: Option<usize>,
    #[serde(default)]
    pub max_utterances: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WikiSection {
    pub heading: String,
    pub text: String,
    pub images: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeTrack {
    pub base_url: String,
    pub is_auto: bool,
    pub language_code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TextParseResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sections: Option<Vec<WikiSection>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub links: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<Option<YoutubeTrack>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub utterances: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn decode_entities(text: &str) -> String {
    RE_ENTITY
        .replace_all(text, |caps: &regex::Captures| {
            let whole = caps.get(0).map(|m| m.as_str()).unwrap_or("");
            let code = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            if let Some(rest) = code.strip_prefix('#') {
                let parsed = if let Some(hex) = rest.strip_prefix(['x', 'X']) {
                    u32::from_str_radix(hex, 16).ok()
                } else {
                    rest.parse::<u32>().ok()
                };
                if let Some(n) = parsed {
                    if (1..=0x10ffff).contains(&n) && !(0xd800..=0xdfff).contains(&n) {
                        if let Some(ch) = char::from_u32(n) {
                            return ch.to_string();
                        }
                    }
                }
                return whole.to_string();
            }
            match code.to_ascii_lowercase().as_str() {
                "amp" => "&".to_string(),
                "lt" => "<".to_string(),
                "gt" => ">".to_string(),
                "quot" => "\"".to_string(),
                "apos" => "'".to_string(),
                "nbsp" => " ".to_string(),
                _ => whole.to_string(),
            }
        })
        .into_owned()
}

/// Linear-time removal of `<tag ...>...</tag>` blocks for specified HTML tag names without regex backreferences.
fn strip_elements(html: &str, tags: &[&str]) -> String {
    let lower = html.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut out = String::with_capacity(html.len());
    let mut cursor = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] == b'<' {
            let rest = &lower[i + 1..];
            let mut matched_tag: Option<&str> = None;
            for &tag in tags {
                if let Some(after) = rest.strip_prefix(tag) {
                    let next_b = after.as_bytes().first().copied();
                    if matches!(
                        next_b,
                        None | Some(b'>')
                            | Some(b' ')
                            | Some(b'\t')
                            | Some(b'\n')
                            | Some(b'\r')
                            | Some(b'/')
                    ) {
                        matched_tag = Some(tag);
                        break;
                    }
                }
            }
            if let Some(tag) = matched_tag {
                let close_pat = format!("</{tag}>");
                if let Some(close_rel) = lower[i + 1 + tag.len()..].find(&close_pat) {
                    out.push_str(&html[cursor..i]);
                    out.push(' ');
                    let next_pos = i + 1 + tag.len() + close_rel + close_pat.len();
                    cursor = next_pos;
                    i = next_pos;
                    continue;
                }
            }
        }
        i += 1;
    }
    out.push_str(&html[cursor..]);
    out
}

fn slice_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

pub fn html_to_text(html: &str, max_chars: usize) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(caps) = RE_TITLE.captures(html) {
        let t = decode_entities(caps.get(1).map(|m| m.as_str()).unwrap_or(""));
        parts.push(format!("タイトル: {}", t.trim()));
    }
    for m in RE_META_TAG.find_iter(html) {
        let tag = m.as_str();
        let key = RE_META_KEY
            .captures(tag)
            .and_then(|c| c.get(1))
            .map(|x| x.as_str());
        let content = RE_META_CONTENT
            .captures(tag)
            .and_then(|c| c.get(1))
            .map(|x| x.as_str());
        if let (Some(k), Some(v)) = (key, content) {
            if !v.is_empty() && RE_ALLOWED_META.is_match(k) {
                parts.push(format!("{k}: {}", decode_entities(v).trim()));
            }
        }
    }
    for caps in RE_JSON_LD.captures_iter(html) {
        if let Some(ld) = caps.get(1) {
            parts.push(format!("JSON-LD: {}", ld.as_str().trim()));
        }
    }
    let stripped = strip_elements(html, &["script", "style", "noscript", "svg", "template"]);
    let with_breaks = RE_BLOCK_HTML.replace_all(&stripped, "\n");
    let no_tags = RE_TAG.replace_all(&with_breaks, " ");
    let decoded = decode_entities(&no_tags);
    let collapsed = RE_SPACES_HTML.replace_all(&decoded, " ");
    let body = RE_NEWLINES.replace_all(&collapsed, "\n").trim().to_string();
    parts.push(format!("本文:\n{body}"));
    let joined = parts.join("\n");
    if max_chars > 0 {
        slice_chars(&joined, max_chars)
    } else {
        joined
    }
}

fn wiki_to_text(html: &str) -> String {
    let stripped = strip_elements(html, &["script", "style", "noscript"]);
    let with_breaks = RE_BLOCK_WIKI.replace_all(&stripped, "\n");
    let no_tags = RE_TAG.replace_all(&with_breaks, " ");
    let decoded = decode_entities(&no_tags);
    let collapsed = RE_SPACES_WIKI.replace_all(&decoded, " ");
    RE_NEWLINES.replace_all(&collapsed, "\n").trim().to_string()
}

fn wiki_body_of(html: &str) -> &str {
    let Some(at) = html.find(r#"class="user-area""#) else {
        return "";
    };
    let Some(gt_rel) = html[at..].find('>') else {
        return "";
    };
    let start = at + gt_rel + 1;
    let end_marker = [r#"id="comment-box""#, r#"id="page-footer""#]
        .iter()
        .filter_map(|m| html[start..].find(m).map(|pos| start + pos))
        .min();
    match end_marker {
        Some(pos) => match html[..pos].rfind('<') {
            Some(lt) if lt >= start => &html[start..lt],
            _ => &html[start..pos],
        },
        None => &html[start..],
    }
}

fn wiki_pieces(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    let mut start = 0usize;
    while chars.len().saturating_sub(start) > WIKI_MAX_SECTION {
        let end = start + WIKI_MAX_SECTION;
        let cut = (start..=end)
            .rev()
            .find(|&i| i < chars.len() && chars[i] == '\n');
        let at = match cut {
            Some(pos) if pos - start > WIKI_MAX_SECTION / 2 => pos,
            _ => end,
        };
        let chunk: String = chars[start..at].iter().collect();
        out.push(chunk.trim().to_string());
        start = at;
    }
    let rest: String = chars[start..].iter().collect();
    if !rest.trim().is_empty() {
        out.push(rest.trim().to_string());
    }
    out
}

/// Finds `<h[2-5] ... id="content_..." ...>...</hN>` without regex backreferences.
fn find_wiki_headings(body: &str) -> Vec<(usize, usize, String)> {
    let lower = body.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + 3 < bytes.len() {
        if bytes[i] == b'<' && bytes[i + 1] == b'h' && (b'2'..=b'5').contains(&bytes[i + 2]) {
            let level = bytes[i + 2] as char;
            if let Some(gt_rel) = lower[i..].find('>') {
                let open_end = i + gt_rel + 1;
                let open_tag = &lower[i..open_end];
                if let Some(id_pos) = open_tag.find(r#"id="content_"#) {
                    let after_id = &open_tag[id_pos + r#"id="content_"#.len()..];
                    if let Some(q_end) = after_id.find('"') {
                        let suffix = &after_id[..q_end];
                        if !suffix.is_empty()
                            && suffix.bytes().all(|b| b.is_ascii_digit() || b == b'_')
                        {
                            let close_tag = format!("</h{level}>");
                            if let Some(close_rel) = lower[open_end..].find(&close_tag) {
                                let close_start = open_end + close_rel;
                                let full_end = close_start + close_tag.len();
                                out.push((i, full_end, body[open_end..close_start].to_string()));
                                i = full_end;
                                continue;
                            }
                        }
                    }
                }
            }
        }
        i += 1;
    }
    out
}

pub fn parse_wiki_page(
    html: &str,
    page_url: &str,
) -> Result<(String, Vec<WikiSection>, Vec<String>), String> {
    let base = Url::parse(page_url).map_err(|e| format!("invalid pageUrl: {e}"))?;
    let raw_title = RE_TITLE
        .captures(html)
        .and_then(|c| c.get(1))
        .map(|m| decode_entities(m.as_str()))
        .unwrap_or_default();
    let title = RE_WIKI_TITLE_SUFFIX
        .replace(&raw_title, "")
        .trim()
        .to_string();

    let body = wiki_body_of(html);
    let marks = find_wiki_headings(body);
    let mut parts: Vec<(String, &str)> = Vec::new();
    let mut last = 0usize;
    let mut heading = title.clone();
    for (start, end, inner_html) in marks {
        parts.push((heading.clone(), &body[last..start]));
        let cleaned_heading = wiki_to_text(&RE_WIKI_PARTIAL_EDIT.replace_all(&inner_html, ""));
        heading = if cleaned_heading.is_empty() {
            title.clone()
        } else {
            cleaned_heading
        };
        last = end;
    }
    parts.push((heading, &body[last..]));

    let mut sections = Vec::new();
    for (part_heading, part_html) in parts {
        let full_text = wiki_to_text(part_html);
        let text = full_text
            .split("\nこのページを編集する")
            .next()
            .unwrap_or("")
            .trim();
        if text.is_empty() {
            continue;
        }
        let images: Vec<String> = RE_WIKI_IMG
            .captures_iter(part_html)
            .filter_map(|c| c.get(1).map(|m| m.as_str().to_string()))
            .collect();
        for piece in wiki_pieces(text) {
            sections.push(WikiSection {
                heading: part_heading.clone(),
                text: piece,
                images: images.clone(),
            });
        }
    }

    let mut links: IndexSet<String> = IndexSet::new();
    let base_host = base.host_str().map(str::to_ascii_lowercase);
    let base_port = base.port_or_known_default();
    for caps in RE_HREF.captures_iter(html) {
        let Some(href) = caps.get(1).map(|m| decode_entities(m.as_str())) else {
            continue;
        };
        let Ok(mut url) = base.join(&href) else {
            continue;
        };
        let same_host = url.host_str().map(str::to_ascii_lowercase) == base_host
            && url.port_or_known_default() == base_port;
        if same_host && url.path().starts_with("/d/") && !RE_WIKI_MENUBAR.is_match(url.path()) {
            url.set_query(None);
            url.set_fragment(None);
            links.insert(url.to_string());
        }
    }

    Ok((title, sections, links.into_iter().collect()))
}

// =============================================================================
// YouTube Watch HTML & Caption Parsing (youtubeCaptions.js offload)
// =============================================================================

fn is_allowed_caption_url(raw: &str) -> bool {
    let Ok(u) = Url::parse(raw) else {
        return false;
    };
    if u.scheme() != "https" {
        return false;
    }
    matches!(
        u.host_str().map(str::to_ascii_lowercase).as_deref(),
        Some("www.youtube.com" | "youtube.com" | "m.youtube.com")
    )
}

pub fn extract_youtube_japanese_track(html: &str) -> Option<YoutubeTrack> {
    let m = RE_YT_PLAYER_START.find(html)?;
    let start = m.end() - 1;
    let bytes = html.as_bytes();
    let mut depth = 0i32;
    let mut in_string = false;
    let mut escaped = false;
    let mut end_idx = None;

    for (i, &b) in bytes.iter().enumerate().skip(start) {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    end_idx = Some(i + 1);
                    break;
                }
            }
            _ => {}
        }
    }

    let json_slice = &html[start..end_idx?];
    let val: serde_json::Value = serde_json::from_str(json_slice).ok()?;
    let tracks = val
        .pointer("/captions/playerCaptionsTracklistRenderer/captionTracks")
        .and_then(|v| v.as_array())?;

    let mut ja_tracks: Vec<YoutubeTrack> = Vec::new();
    for t in tracks {
        let lang = t.get("languageCode").and_then(|v| v.as_str()).unwrap_or("");
        let base_url = t.get("baseUrl").and_then(|v| v.as_str()).unwrap_or("");
        if RE_JA_LANG.is_match(lang) && is_allowed_caption_url(base_url) {
            let is_auto = t.get("kind").and_then(|v| v.as_str()) == Some("asr");
            ja_tracks.push(YoutubeTrack {
                base_url: base_url.to_string(),
                is_auto,
                language_code: lang.to_string(),
            });
        }
    }
    if ja_tracks.is_empty() {
        return None;
    }
    ja_tracks
        .iter()
        .find(|t| !t.is_auto)
        .cloned()
        .or_else(|| ja_tracks.into_iter().next())
}

#[derive(Debug, Clone)]
struct CaptionCue {
    start_ms: i64,
    dur_ms: i64,
    text: String,
}

fn clean_cue_text(raw: &str) -> String {
    let decoded = decode_entities(raw);
    let no_sound = RE_SOUND_TAG.replace_all(&decoded, " ");
    RE_WHITESPACE.replace_all(&no_sound, " ").trim().to_string()
}

fn parse_json3_captions(body: &str) -> Vec<CaptionCue> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let Some(events) = val.get("events").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut cues = Vec::new();
    for ev in events {
        let Some(segs) = ev.get("segs").and_then(|v| v.as_array()) else {
            continue;
        };
        let joined: String = segs
            .iter()
            .filter_map(|s| s.get("utf8").and_then(|u| u.as_str()))
            .collect();
        let text = clean_cue_text(&joined);
        if text.is_empty() {
            continue;
        }
        let start_ms = ev.get("tStartMs").and_then(|v| v.as_i64()).unwrap_or(0);
        let dur_ms = ev.get("dDurationMs").and_then(|v| v.as_i64()).unwrap_or(0);
        cues.push(CaptionCue {
            start_ms,
            dur_ms,
            text,
        });
    }
    cues
}

fn parse_xml_captions(xml: &str) -> Vec<CaptionCue> {
    let mut cues = Vec::new();
    for caps in RE_XML_TEXT.captures_iter(xml) {
        let attrs = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let start_sec = RE_ATTR_START
            .captures(attrs)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<f64>().ok())
            .unwrap_or(0.0);
        let dur_sec = RE_ATTR_DUR
            .captures(attrs)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<f64>().ok())
            .unwrap_or(0.0);
        let inner = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        let no_tags = RE_TAG.replace_all(inner, "");
        let text = clean_cue_text(&no_tags);
        if text.is_empty() {
            continue;
        }
        cues.push(CaptionCue {
            start_ms: (start_sec * 1000.0).round() as i64,
            dur_ms: (dur_sec * 1000.0).round() as i64,
            text,
        });
    }
    if !cues.is_empty() {
        return cues;
    }
    for caps in RE_XML_P.captures_iter(xml) {
        let attrs = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let start_ms = RE_ATTR_T
            .captures(attrs)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<i64>().ok())
            .unwrap_or(0);
        let dur_ms = RE_ATTR_D
            .captures(attrs)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<i64>().ok())
            .unwrap_or(0);
        let inner = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        let no_tags = RE_TAG.replace_all(inner, "");
        let text = clean_cue_text(&no_tags);
        if text.is_empty() {
            continue;
        }
        cues.push(CaptionCue {
            start_ms,
            dur_ms,
            text,
        });
    }
    cues
}

fn clean_spoken_chunk(raw: &str) -> String {
    let no_url = RE_URL.replace_all(raw, "");
    let s = RE_WHITESPACE.replace_all(&no_url, " ").trim().to_string();
    if s.is_empty() {
        return String::new();
    }
    let plain_len = s
        .chars()
        .filter(|c| !c.is_whitespace() && !is_punct_or_symbol(*c))
        .count();
    if plain_len < 10 {
        return String::new();
    }
    slice_chars(&s, 150)
}

fn is_punct_or_symbol(c: char) -> bool {
    c.is_ascii_punctuation()
        || matches!(
            c,
            '。' | '、'
                | '！'
                | '？'
                | '「'
                | '」'
                | '『'
                | '』'
                | '（'
                | '）'
                | '【'
                | '】'
                | '・'
                | '…'
                | '〜'
                | 'ー'
                | '♪'
        )
}

pub fn parse_youtube_captions_to_utterances(body: &str, max_utterances: usize) -> Vec<String> {
    let trimmed = body.trim_start();
    let mut cues = if trimmed.starts_with('{') {
        parse_json3_captions(trimmed)
    } else {
        Vec::new()
    };
    if cues.is_empty() {
        cues = parse_xml_captions(body);
    }
    if cues.is_empty() || max_utterances == 0 {
        return Vec::new();
    }

    let mut chunks = Vec::new();
    let mut buf = String::new();
    let mut prev_end_ms: Option<i64> = None;

    let flush = |buf: &mut String, chunks: &mut Vec<String>| {
        let cleaned = clean_spoken_chunk(buf);
        if !cleaned.is_empty() {
            chunks.push(cleaned);
        }
        buf.clear();
    };

    for cue in &cues {
        let piece = clean_cue_text(&cue.text);
        if piece.is_empty() {
            continue;
        }
        let gap = prev_end_ms.map(|e| cue.start_ms - e).unwrap_or(0);
        let ends_sentence = buf
            .chars()
            .last()
            .is_some_and(|c| matches!(c, '。' | '！' | '？' | '!' | '?'));
        if !buf.is_empty() && (gap >= 1200 || ends_sentence || buf.chars().count() >= 70) {
            flush(&mut buf, &mut chunks);
        }
        if !buf.is_empty() {
            let need_space = buf
                .bytes()
                .last()
                .is_some_and(|b| b.is_ascii_alphanumeric())
                && piece
                    .bytes()
                    .next()
                    .is_some_and(|b| b.is_ascii_alphanumeric());
            if need_space {
                buf.push(' ');
            }
        }
        buf.push_str(&piece);
        prev_end_ms = Some(cue.start_ms + cue.dur_ms);
    }
    flush(&mut buf, &mut chunks);

    let unique: IndexSet<String> = chunks.into_iter().collect();
    let unique: Vec<String> = unique.into_iter().collect();
    if unique.len() <= max_utterances {
        return unique;
    }
    (0..max_utterances)
        .map(|i| unique[(i * unique.len()) / max_utterances].clone())
        .collect()
}

pub fn parse_text(req: &TextParseRequest) -> TextParseResponse {
    match req.op.as_str() {
        "html_to_text" => {
            let html = req.html.as_deref().unwrap_or("");
            let max_chars = req.max_chars.unwrap_or(DEFAULT_MAX_TEXT_CHARS);
            TextParseResponse {
                text: Some(html_to_text(html, max_chars)),
                ..Default::default()
            }
        }
        "wiki_page" => {
            let html = req.html.as_deref().unwrap_or("");
            let Some(page_url) = req.page_url.as_deref() else {
                return TextParseResponse {
                    error: Some("missing pageUrl".to_string()),
                    ..Default::default()
                };
            };
            match parse_wiki_page(html, page_url) {
                Ok((title, sections, links)) => TextParseResponse {
                    title: Some(title),
                    sections: Some(sections),
                    links: Some(links),
                    ..Default::default()
                },
                Err(e) => TextParseResponse {
                    error: Some(e),
                    ..Default::default()
                },
            }
        }
        "youtube_extract_track" => {
            let html = req.html.as_deref().unwrap_or("");
            TextParseResponse {
                track: Some(extract_youtube_japanese_track(html)),
                ..Default::default()
            }
        }
        "youtube_parse_captions" => {
            let body = req.body.as_deref().unwrap_or("");
            let max_u = req.max_utterances.unwrap_or(20).clamp(1, 100);
            TextParseResponse {
                utterances: Some(parse_youtube_captions_to_utterances(body, max_u)),
                ..Default::default()
            }
        }
        _ => TextParseResponse {
            error: Some(format!("unknown op: {}", req.op)),
            ..Default::default()
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_entities_rejects_null_and_surrogates() {
        assert_eq!(
            decode_entities("a&#0;b&#x0;c&#xd800;d&#xdfff;e&#x6771;"),
            "a&#0;b&#x0;c&#xd800;d&#xdfff;e東"
        );
    }

    #[test]
    fn html_to_text_matches_url_fetcher_contract() {
        let html = r#"<html><head>
            <title>技術 &amp; 交流会</title>
            <meta property="og:description" content="11/3 19時〜">
            <meta name="viewport" content="width=device-width">
            <meta property="og:image" content="https://example.com/cover.jpg">
            <meta name="twitter:image" content="https://example.com/tw.jpg">
            <meta property="og:image:width" content="1200">
            <script type="application/ld+json">{"@type":"Event","startDate":"2026-11-03T19:00+09:00"}</script>
            <style>body { color: red }</style>
        </head><body><h1>本文</h1><p>場所:&#x6771;&#20140;</p><script>evil()</script><noscript>no</noscript></body></html>"#;
        let text = html_to_text(html, 20_000);
        assert!(text.starts_with("タイトル: 技術 & 交流会"));
        assert!(text.contains("og:description: 11/3 19時〜"));
        assert!(!text.contains("viewport"));
        assert!(text.contains("og:image: https://example.com/cover.jpg"));
        assert!(text.contains("twitter:image: https://example.com/tw.jpg"));
        assert!(!text.contains("og:image:width"));
        assert!(text.contains(r#"JSON-LD: {"@type":"Event","startDate":"2026-11-03T19:00+09:00"}"#));
        assert!(text.contains("本文\n場所:東京"));
        assert!(!text.contains("evil"));
        assert!(!text.contains("color: red"));
    }

    #[test]
    fn parse_wiki_page_matches_js_contract() {
        let html = r#"<html><head><title>キャラクター - テストwiki</title></head><body>
            <div id="page-body-inner"><div class="user-area">
              <h3 id="content_1">個性的なキャラクター <a title="部分編集" href="https://seesaawiki.jp/x/e/edit">✎</a></h3>
              <p>いろいろいます。</p>
              <h4 id="content_1_1">よつろん <a title="部分編集" href="https://seesaawiki.jp/x/e/edit?id=2">✎</a></h4>
              <p>四葉の&amp;笑顔。</p><img src="https://image01.seesaawiki.jp/n/a.png"><img src="https://static.seesaawiki.jp/icon.gif">
              <h4 id="content_1_2">クリーム</h4><p>謎の生物。<br>被害者。</p>
            </div></div>
            <div id="comment-box"><div class="text">コメント欄の書き込み</div></div>
            <div id="page-footer">footer</div>
            <div class="user-area"><h2>Menu</h2><a href="/d/MenuBar1">menu</a></div>
            <a href="/d/%a4%ce%a4%d0">名言</a> <a href="https://other.example/d/x">外</a> <a href="/t/external-link/x">x</a> <a href="/d/page?foo=1#top">q</a>
            </body></html>"#;
        let (title, sections, mut links) =
            parse_wiki_page(html, "https://example.memo.wiki/d/chars").unwrap();
        assert_eq!(title, "キャラクター");
        assert_eq!(
            sections,
            vec![
                WikiSection {
                    heading: "個性的なキャラクター".into(),
                    text: "いろいろいます。".into(),
                    images: vec![],
                },
                WikiSection {
                    heading: "よつろん".into(),
                    text: "四葉の&笑顔。".into(),
                    images: vec!["https://image01.seesaawiki.jp/n/a.png".into()],
                },
                WikiSection {
                    heading: "クリーム".into(),
                    text: "謎の生物。\n被害者。".into(),
                    images: vec![],
                },
            ]
        );
        links.sort();
        assert_eq!(
            links,
            vec![
                "https://example.memo.wiki/d/%a4%ce%a4%d0".to_string(),
                "https://example.memo.wiki/d/page".to_string(),
            ]
        );
    }

    #[test]
    fn youtube_track_and_captions_parsing_works() {
        let html = r#"<script>var ytInitialPlayerResponse = {"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=abc&lang=ja","languageCode":"ja","kind":"asr"},{"baseUrl":"https://www.youtube.com/api/timedtext?v=abc&lang=ja-JP","languageCode":"ja-JP"}]}}};</script>"#;
        let track = extract_youtube_japanese_track(html).unwrap();
        assert_eq!(track.language_code, "ja-JP");
        assert!(!track.is_auto);

        let json3 = r#"{"events":[{"tStartMs":0,"dDurationMs":1000,"segs":[{"utf8":"これめちゃくちゃ面白いゲームなんだよね。"}]},{"tStartMs":5000,"dDurationMs":1000,"segs":[{"utf8":"[音楽] 次はこのステージに挑戦していくよ！"}]}]}"#;
        let utts = parse_youtube_captions_to_utterances(json3, 10);
        assert_eq!(utts.len(), 2);
        assert!(utts[0].contains("面白いゲーム"));
        assert!(!utts[1].contains("[音楽]"));
    }
}
