use chrono::{DateTime, NaiveDate, NaiveDateTime, Timelike, Utc};
use flate2::{write::DeflateEncoder, Compression};
use indexmap::{IndexMap, IndexSet};
use once_cell::sync::Lazy;
use rayon::prelude::*;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::Write;
use std::time::Instant;
use unicode_normalization::UnicodeNormalization;
use url::Url;

const SIMULTANEOUS_WINDOW_MS: i64 = 15 * 1000;
const BURST_WINDOW_MS: i64 = 20 * 1000;
const CROSS_DELETE_REPOST_WINDOW_MS: i64 = 10 * 60 * 1000;
const SELF_DELETE_REPOST_WINDOW_MS: i64 = 3 * 60 * 1000;
const RAPID_DELETE_WINDOW_MS: i64 = 5 * 60 * 1000;
const MAX_SCORE_BATCH_ITEMS: usize = 512;
const MAX_MESSAGES_PER_AUTHOR: usize = 256;
const MAX_IMPOSTOR_AUTHORS: usize = 32;
const MAX_CENTROID_DIM: usize = 4096;
const MAX_MESSAGE_CONTENT_BYTES: usize = 16 * 1024;
const MAX_NAME_BYTES: usize = 512;

static GENERIC_URL_HOSTS: Lazy<HashSet<&'static str>> = Lazy::new(|| {
    HashSet::from([
        "cdn.discordapp.com",
        "media.discordapp.net",
        "discord.com",
        "discordapp.com",
        "tenor.com",
        "media.tenor.com",
        "giphy.com",
        "media.giphy.com",
        "imgur.com",
        "i.imgur.com",
    ])
});

static COMMON_TOKENS: Lazy<HashSet<&'static str>> = Lazy::new(|| {
    HashSet::from([
        "https",
        "http",
        "www",
        "com",
        "net",
        "org",
        "the",
        "and",
        "for",
        "that",
        "this",
        "with",
        "from",
        "you",
        "are",
        "not",
        "lol",
        "今日",
        "昨日",
        "明日",
        "自分",
        "本当",
        "普通",
        "大丈夫",
        "問題",
        "時間",
        "最近",
        "一応",
        "結構",
        "全然",
        "多分",
        "最初",
        "最後",
        "意味",
        "理由",
        "確認",
        "参加",
        "動画",
        "配信",
        "ゲーム",
        "サーバー",
        "チャンネル",
        "メッセージ",
        "コメント",
        "機能",
        "記憶",
        "可能性",
        "可能",
        "状態",
        "説明",
        "変更",
        "対応",
        "作成",
        "利用",
        "必要",
        "場合",
        "方法",
        "内容",
        "結果",
        "募集",
        "興味",
        "無料",
        "サイト",
        "プレイ",
        "設定",
        "表示",
        "追加",
        "削除",
        "編集",
        "更新",
        "修正",
        "情報",
        "環境",
        "状況",
        "予定",
        "感覚",
        "気分",
        "気持ち",
        "雰囲気",
        "関係",
        "影響",
        "原因",
        "対策",
        "解決",
        "準備",
        "開始",
        "終了",
        "完了",
        "失敗",
        "成功",
        "質問",
        "回答",
        "意見",
        "感想",
        "話題",
        "ネタ",
        "放送",
        "アーカイブ",
        "チャット",
        "ボイス",
        "ロール",
        "イベント",
        "キャラ",
        "キャラクター",
        "アニメ",
        "マンガ",
        "漫画",
        "映画",
        "音楽",
        "写真",
        "画像",
        "イラスト",
        "アイコン",
        "プロフィール",
        "アカウント",
        "ユーザー",
        "メンバー",
        "フレンド",
        "チーム",
        "グループ",
        "ツール",
        "アプリ",
        "ソフト",
        "スマホ",
        "パソコン",
        "ネット",
        "ログイン",
        "インストール",
        "ダウンロード",
        "アップデート",
        "バージョン",
        "エラー",
        "バグ",
        "テスト",
        "チェック",
        "リスト",
        "データ",
        "ファイル",
        "リンク",
        "テキスト",
        "システム",
        "レベル",
        "ポイント",
        "スコア",
        "ランク",
        "アイテム",
        "スキル",
        "ガチャ",
        "マルチ",
        "ソロ",
        "クリア",
        "スタート",
        "リセット",
        "バランス",
        "ダメージ",
        "シリーズ",
        "タイトル",
        "ネタバレ",
        "コラボ",
        "ライブ",
        "グッズ",
        "了解",
        "承知",
        "実際",
        "基本",
        "絶対",
        "完全",
        "特別",
        "具体的",
        "個人的",
        "一般的",
        "直接",
        "自動",
        "手動",
        "今回",
        "次回",
        "前回",
        "毎回",
        "全部",
        "全員",
        "全体",
        "一部",
        "半分",
        "以上",
        "以下",
        "以外",
        "以内",
        "前後",
        "左右",
        "上下",
        "中心",
        "周り",
        "相手",
        "他人",
        "本人",
        "人間",
        "友達",
        "家族",
        "仕事",
        "学校",
        "会社",
        "生活",
        "毎日",
        "毎週",
        "毎月",
        "今年",
        "来年",
        "去年",
        "午前",
        "午後",
        "深夜",
        "夕方",
        "休日",
        "平日",
        "一緒",
        "結局",
        "大変",
        "無理",
        "最高",
        "最悪",
        "微妙",
        "適当",
        "簡単",
        "難しい",
        "面白い",
        "楽しい",
        "嬉しい",
        "悲しい",
        "お願い",
        "お疲れ",
        "ありがとう",
        "よろしく",
    ])
});

const JAPANESE_FUNCTION_WORDS: &[&str] = &[
    "というか",
    "ていうか",
    "っていう",
    "だけどね",
    "ですから",
    "なんです",
    "なんだけど",
    "だけど",
    "けどさ",
    "ですね",
    "ですよ",
    "だよね",
    "やっぱ",
    "ちなみ",
    "そもそも",
    "個人的",
    "だから",
    "なので",
    "しかも",
    "むしろ",
    "せめて",
    "さすがに",
    "てか",
    "なんか",
    "まあ",
    "一応",
    "マジ",
    "普通",
    "って",
    "けど",
    "のに",
    "から",
    "まで",
    "しか",
    "だけ",
    "とか",
    "ので",
    "ため",
    "だわ",
    "だろ",
    "じゃん",
    "やん",
    "かな",
    "かも",
    "だよ",
    "だね",
    "です",
    "ます",
    "やろ",
    "なんよ",
    "俺",
    "僕",
    "私",
    "わい",
    "ワイ",
];

static RE_URL_NOISE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)https?://\S+").unwrap());
static RE_MENTION_NOISE: Lazy<Regex> = Lazy::new(|| Regex::new(r"<[@#&!]?\d+>").unwrap());
static RE_NAME_STRIP: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"[\s_.\-/\\|★☆♪♫♡♥❤✨・•·~〜!！?？@＠#＃()（）\[\]【】「」『』<>＜＞〈〉《》:：;；,、。+＋=＝*＊^＾$＄%％&＆]+").unwrap()
});
static RE_NAME_SUFFIX: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:sub|alt|sab|sabu|2nd|3rd|main|さぶあか|べつあか|ほんあか|うらあか|さぶ|別垢|本垢|裏垢|垢|裏|2代目|二代目|復活)+$").unwrap()
});
static RE_TRAILING_DIGITS: Lazy<Regex> = Lazy::new(|| Regex::new(r"\d+$").unwrap());
static RE_ELLIPSIS: Lazy<Regex> = Lazy::new(|| Regex::new(r"…|\.{2,}|。。").unwrap());
static RE_BRACKETS: Lazy<Regex> = Lazy::new(|| Regex::new(r"[「」『』（）()]").unwrap());
static RE_PERIOD_END: Lazy<Regex> = Lazy::new(|| Regex::new(r"[。.]\s*$").unwrap());
static RE_TILDE: Lazy<Regex> = Lazy::new(|| Regex::new(r"[〜~ー]{2,}|[〜~]").unwrap());
static RE_CUSTOM_EMOJI: Lazy<Regex> = Lazy::new(|| Regex::new(r"<a?:\w+:\d+>").unwrap());
static RE_MENTION_TARGET: Lazy<Regex> = Lazy::new(|| Regex::new(r"<@!?(\d{15,22})>").unwrap());
static RE_RAW_URL: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)https?://[^\s<>()]+").unwrap());
static RE_DISTINCTIVE_TOK: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"[ァ-ヴー]{3,}|[一-龯々]{2,}|[a-z][a-z0-9_]{2,}").unwrap());
static RE_KANJI_RUN: Lazy<Regex> = Lazy::new(|| Regex::new(r"[一-龯々]{2,}").unwrap());
static RE_KATA_RUN: Lazy<Regex> = Lazy::new(|| Regex::new(r"[ァ-ヴー]{3,}").unwrap());
static RE_DIGITS_RUN: Lazy<Regex> = Lazy::new(|| Regex::new(r"\d{2,}").unwrap());
static RE_WHITESPACE_RUN: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());
static RE_REPOST_STRIP: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"[\s、。,.!?！？「」『』()（）\[\]【】~〜ー\-_・…]").unwrap());

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    #[serde(rename = "guildID")]
    pub guild_id: Option<String>,
    pub guild_name: Option<String>,
    #[serde(default)]
    pub cross_guild: bool,
    #[serde(rename = "userID")]
    pub user_id: Option<String>,
    pub username: Option<String>,
    pub global_name: Option<String>,
    pub nick: Option<String>,
    pub avatar_hash: Option<String>,
    #[serde(rename = "avatarURL")]
    pub avatar_url: Option<String>,
    pub account_created_at: Option<String>,
    pub joined_at: Option<String>,
    pub invite_code: Option<String>,
    pub status: Option<String>,
    pub status_at: Option<String>,
    pub moderation_reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: Option<String>,
    #[serde(rename = "authorID")]
    pub author_id: Option<String>,
    #[serde(rename = "channelID")]
    pub channel_id: Option<String>,
    #[serde(default)]
    pub content: String,
    pub ts: Option<String>,
    #[serde(default)]
    pub deleted: bool,
    pub deleted_by: Option<String>,
    #[serde(rename = "moderatorID")]
    pub moderator_id: Option<String>,
    #[serde(default)]
    pub edited_before: bool,
    pub event_ts: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScorePairItem {
    pub id: String,
    pub suspect_profile: Option<Profile>,
    pub candidate_profile: Option<Profile>,
    #[serde(default)]
    pub suspect_messages: Vec<Message>,
    #[serde(default)]
    pub candidate_messages: Vec<Message>,
    pub suspect_centroid: Option<Vec<f64>>,
    pub candidate_centroid: Option<Vec<f64>>,
    pub impostor_messages: Option<Vec<Vec<Message>>>,
    #[serde(default)]
    pub suspect_profile_ref: Option<usize>,
    #[serde(default)]
    pub candidate_profile_ref: Option<usize>,
    #[serde(default)]
    pub suspect_messages_ref: Option<usize>,
    #[serde(default)]
    pub candidate_messages_ref: Option<usize>,
    #[serde(default)]
    pub suspect_centroid_ref: Option<usize>,
    #[serde(default)]
    pub candidate_centroid_ref: Option<usize>,
    #[serde(default)]
    pub impostor_messages_refs: Option<Vec<usize>>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScoreBatchRequest {
    pub now_ms: i64,
    #[serde(default)]
    pub profiles: Vec<Profile>,
    #[serde(default)]
    pub message_lists: Vec<Vec<Message>>,
    #[serde(default)]
    pub centroids: Vec<Vec<f64>>,
    #[serde(default)]
    pub items: Vec<ScorePairItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScoreMetrics {
    pub cross_guild: bool,
    pub timing_delta_ms: Option<i64>,
    pub account_age_at_join_ms: Option<i64>,
    pub created_after_mod: bool,
    pub invite_match: bool,
    pub avatar_hash_match: bool,
    pub name_similarity: f64,
    pub stylometry_similarity: Option<f64>,
    pub ngram_similarity: Option<f64>,
    pub topic_agnostic_grammar_sim: Option<f64>,
    pub function_word_sim: Option<f64>,
    pub compression_similarity: Option<f64>,
    pub impostors_score: Option<f64>,
    pub impostors_count: usize,
    pub distinctive_vocab_overlap: Option<f64>,
    pub shared_tokens: Vec<String>,
    pub ending_similarity: Option<f64>,
    pub shared_emojis: Vec<String>,
    pub shared_mention_targets: Vec<String>,
    pub shared_url_domains: Vec<String>,
    pub handover_gap_ms: Option<i64>,
    pub hour_similarity: Option<f64>,
    pub iet_ks_similarity: Option<f64>,
    pub channel_overlap: Option<f64>,
    pub embedding_similarity: Option<f64>,
    pub simultaneous_minutes: usize,
    pub cross_account_delete_reposts: usize,
    pub deleted_message_count: usize,
    pub mod_deleted_message_count: usize,
    pub self_delete_repost_count: usize,
    pub rapid_delete_count: usize,
    pub mod_deleted_repost_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScorePairResult {
    pub id: String,
    pub score: i32,
    pub signals: Vec<String>,
    pub counter_signals: Vec<String>,
    pub metrics: ScoreMetrics,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoreBatchResponse {
    pub results: Vec<ScorePairResult>,
    pub elapsed_ms: u64,
}

fn is_mod_status(status: Option<&str>) -> bool {
    matches!(status, Some("banned" | "kicked" | "restricted"))
}

fn non_empty(s: Option<&str>) -> Option<&str> {
    s.map(str::trim).filter(|v| !v.is_empty())
}

fn round3(v: f64) -> f64 {
    let r = (v * 1000.0).round() / 1000.0;
    if r == 0.0 {
        0.0
    } else {
        r
    }
}

fn round_pct(v: f64) -> i64 {
    if v >= 0.0 {
        (v * 100.0 + 0.5).floor() as i64
    } else {
        (v * 100.0).round() as i64
    }
}

fn parse_ts_ms(raw: Option<&str>) -> Option<i64> {
    let s = non_empty(raw)?;
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.timestamp_millis());
    }
    if let Ok(dt) = DateTime::parse_from_rfc2822(s) {
        return Some(dt.timestamp_millis());
    }
    if let Ok(ndt) = NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S") {
        return Some(DateTime::<Utc>::from_naive_utc_and_offset(ndt, Utc).timestamp_millis());
    }
    if let Ok(nd) = NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        let ndt = nd.and_hms_opt(0, 0, 0)?;
        return Some(DateTime::<Utc>::from_naive_utc_and_offset(ndt, Utc).timestamp_millis());
    }
    None
}

fn jst_hour_from_raw(raw: Option<&str>) -> Option<usize> {
    let s = non_empty(raw)?;
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        let utc_dt = dt.with_timezone(&Utc);
        return Some(((utc_dt.hour() + 9) % 24) as usize);
    }
    let ms = parse_ts_ms(Some(s))?;
    let dt = DateTime::<Utc>::from_timestamp_millis(ms)?;
    Some(((dt.hour() + 9) % 24) as usize)
}

fn has_cjk_or_kana(s: &str) -> bool {
    s.chars().any(|ch| {
        let cp = ch as u32;
        (0x3040..=0x30ff).contains(&cp) || (0x3400..=0x9fff).contains(&cp)
    })
}

fn katakana_to_hiragana(s: &str) -> String {
    s.chars()
        .map(|ch| {
            let cp = ch as u32;
            if (0x30a1..=0x30f6).contains(&cp) {
                char::from_u32(cp - 0x60).unwrap_or(ch)
            } else {
                ch
            }
        })
        .collect()
}

fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn normalize_name(s: &str) -> (String, String) {
    let s = truncate_utf8(s, MAX_NAME_BYTES);
    let nfkc: String = s.nfkc().collect();
    let lowered = katakana_to_hiragana(nfkc.to_lowercase().trim());
    let cleaned = RE_NAME_STRIP.replace_all(&lowered, "").into_owned();
    let step1 = RE_NAME_SUFFIX.replace_all(&cleaned, "");
    let step2 = RE_TRAILING_DIGITS.replace_all(&step1, "");
    let stem = RE_NAME_SUFFIX.replace_all(&step2, "").into_owned();
    let min_stem_len = if has_cjk_or_kana(&stem) { 2 } else { 3 };
    let stem_len = stem.encode_utf16().count();
    let final_stem = if stem_len >= min_stem_len {
        stem
    } else {
        cleaned.clone()
    };
    (cleaned, final_stem)
}

fn dice_similarity(a: &str, b: &str) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    if a == b {
        return 1.0;
    }
    let ca: Vec<char> = a.chars().collect();
    let cb: Vec<char> = b.chars().collect();
    if ca.len() < 2 || cb.len() < 2 {
        return 0.0;
    }
    let mut map_a: IndexMap<(char, char), usize> = IndexMap::new();
    for w in ca.windows(2) {
        *map_a.entry((w[0], w[1])).or_insert(0) += 1;
    }
    let mut map_b: IndexMap<(char, char), usize> = IndexMap::new();
    for w in cb.windows(2) {
        *map_b.entry((w[0], w[1])).or_insert(0) += 1;
    }
    let mut overlap = 0usize;
    for (bg, cnt_a) in &map_a {
        if let Some(cnt_b) = map_b.get(bg) {
            overlap += (*cnt_a).min(*cnt_b);
        }
    }
    (2 * overlap) as f64 / ((ca.len() - 1) + (cb.len() - 1)) as f64
}

fn string_name_similarity(raw_a: &str, raw_b: &str) -> f64 {
    let (cleaned_a, stem_a) = normalize_name(raw_a);
    let (cleaned_b, stem_b) = normalize_name(raw_b);
    if cleaned_a.is_empty() || cleaned_b.is_empty() {
        return 0.0;
    }
    let min_exact = if has_cjk_or_kana(&cleaned_a) { 2 } else { 3 };
    if cleaned_a.chars().count() >= min_exact && cleaned_a == cleaned_b {
        return 1.0;
    }
    let min_stem = if has_cjk_or_kana(&stem_a) { 2 } else { 4 };
    if stem_a.chars().count() >= min_stem && stem_a == stem_b {
        return 0.92;
    }
    let len_sa = stem_a.chars().count();
    let len_sb = stem_b.chars().count();
    let (shorter, longer, s_len, l_len) = if len_sa <= len_sb {
        (&stem_a, &stem_b, len_sa, len_sb)
    } else {
        (&stem_b, &stem_a, len_sb, len_sa)
    };
    if l_len > 0 {
        let ratio = s_len as f64 / l_len as f64;
        let can_contain = if has_cjk_or_kana(shorter) {
            if s_len >= 3 {
                ratio >= 0.5
            } else {
                s_len == 2 && ratio >= 0.65
            }
        } else {
            s_len >= 4 && ratio >= 0.5
        };
        if can_contain && longer.contains(shorter.as_str()) {
            return (0.78 + 0.15 * ratio).min(0.95);
        }
    }
    dice_similarity(&cleaned_a, &cleaned_b).max(dice_similarity(&stem_a, &stem_b))
}

fn profile_names(profile: Option<&Profile>) -> Vec<&str> {
    let Some(p) = profile else {
        return Vec::new();
    };
    [&p.username, &p.global_name, &p.nick]
        .into_iter()
        .flatten()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect()
}

fn name_similarity(a: Option<&Profile>, b: Option<&Profile>) -> (f64, Option<(String, String)>) {
    let names_a = profile_names(a);
    let names_b = profile_names(b);
    let mut best = 0.0;
    let mut matched = None;
    for na in &names_a {
        for nb in &names_b {
            let s = string_name_similarity(na, nb);
            if s > best {
                best = s;
                matched = Some(((*na).to_string(), (*nb).to_string()));
            }
        }
    }
    (best, matched)
}

fn strip_noise(text: &str) -> String {
    let text = truncate_utf8(text, MAX_MESSAGE_CONTENT_BYTES);
    let no_url = RE_URL_NOISE.replace_all(text, " ");
    let no_mention = RE_MENTION_NOISE.replace_all(&no_url, " ");
    no_mention.trim().to_string()
}

fn has_laugh_w(text: &str) -> bool {
    if text.contains('ｗ') {
        return true;
    }
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_alphabetic() {
            let start = i;
            let mut all_w = true;
            while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
                if bytes[i] != b'w' && bytes[i] != b'W' {
                    all_w = false;
                }
                i += 1;
            }
            if all_w && i > start {
                return true;
            }
        } else {
            i += 1;
        }
    }
    false
}

fn is_extended_pictographic(ch: char) -> bool {
    let cp = ch as u32;
    matches!(
        cp,
        0x203C | 0x2049
            | 0x2122
            | 0x2139
            | 0x2194..=0x21AA
            | 0x231A..=0x23FA
            | 0x24C2
            | 0x25AA..=0x27BF
            | 0x2934..=0x2B55
            | 0x3030
            | 0x303D
            | 0x3297
            | 0x3299
            | 0x1F000..=0x1FAFF
    )
}

fn extract_stylometry(messages: &[Message]) -> Option<[f64; 20]> {
    if messages.is_empty() {
        return None;
    }
    let texts: Vec<String> = messages
        .iter()
        .map(|m| strip_noise(&m.content))
        .filter(|s| !s.is_empty())
        .collect();
    if texts.is_empty() {
        return None;
    }

    let mut total_chars = 0usize;
    let mut excl = 0usize;
    let mut quest = 0usize;
    let mut full_punct = 0usize;
    let mut half_punct = 0usize;
    let mut comma = 0usize;
    let mut ellipsis = 0usize;
    let mut brackets = 0usize;
    let mut period = 0usize;
    let mut tilde = 0usize;
    let mut newline = 0usize;
    let mut kusa = 0usize;
    let mut laugh_w = 0usize;
    let mut laugh_kanji = 0usize;
    let mut emoji = 0usize;
    let mut hira = 0usize;
    let mut kata = 0usize;
    let mut kanji = 0usize;
    let mut ascii = 0usize;

    for t in &texts {
        total_chars += t.encode_utf16().count();
        if t.contains('!') || t.contains('！') {
            excl += 1;
        }
        if t.contains('?') || t.contains('？') {
            quest += 1;
        }
        if t.chars().any(|c| matches!(c, '！' | '？' | '（' | '）')) {
            full_punct += 1;
        }
        if t.chars().any(|c| matches!(c, '!' | '?' | '(' | ')')) {
            half_punct += 1;
        }
        if t.contains('、') {
            comma += 1;
        }
        if RE_ELLIPSIS.is_match(t) {
            ellipsis += 1;
        }
        if RE_BRACKETS.is_match(t) {
            brackets += 1;
        }
        if RE_PERIOD_END.is_match(t) {
            period += 1;
        }
        if RE_TILDE.is_match(t) {
            tilde += 1;
        }
        if t.contains('\n') {
            newline += 1;
        }
        if t.contains('草') {
            kusa += 1;
        }
        if has_laugh_w(t) {
            laugh_w += 1;
        }
        if t.contains('笑') {
            laugh_kanji += 1;
        }
        if RE_CUSTOM_EMOJI.is_match(t) || t.chars().any(is_extended_pictographic) {
            emoji += 1;
        }
        for ch in t.chars() {
            let cp = ch as u32;
            if (0x3040..=0x309F).contains(&cp) {
                hira += 1;
            } else if (0x30A0..=0x30FF).contains(&cp) {
                kata += 1;
            } else if (0x4E00..=0x9FFF).contains(&cp) || (0x3400..=0x4DBF).contains(&cp) {
                kanji += 1;
            } else if (0x41..=0x5A).contains(&cp) || (0x61..=0x7A).contains(&cp) {
                ascii += 1;
            }
        }
    }

    let mut dated: Vec<(&str, i64)> = messages
        .iter()
        .filter_map(|m| {
            let t = parse_ts_ms(m.ts.as_deref())?;
            let ch = m.channel_id.as_deref().unwrap_or("");
            Some((ch, t))
        })
        .collect();
    dated.sort_by_key(|x| x.1);

    let mut burst_count = 0usize;
    for w in dated.windows(2) {
        if w[0].0 == w[1].0 && (w[1].1 - w[0].1) <= BURST_WINDOW_MS {
            burst_count += 1;
        }
    }
    let burst_ratio = if dated.len() >= 2 {
        burst_count as f64 / (dated.len() - 1) as f64
    } else {
        0.0
    };

    let n = texts.len() as f64;
    let char_denom = (total_chars.max(1)) as f64;
    Some([
        ((total_chars as f64 / n) / 80.0).min(1.0),
        excl as f64 / n,
        quest as f64 / n,
        full_punct as f64 / n,
        half_punct as f64 / n,
        comma as f64 / n,
        ellipsis as f64 / n,
        brackets as f64 / n,
        period as f64 / n,
        tilde as f64 / n,
        newline as f64 / n,
        kusa as f64 / n,
        laugh_w as f64 / n,
        laugh_kanji as f64 / n,
        emoji as f64 / n,
        burst_ratio,
        hira as f64 / char_denom,
        kata as f64 / char_denom,
        kanji as f64 / char_denom,
        ascii as f64 / char_denom,
    ])
}

fn cosine_similarity(a: &[f64], b: &[f64]) -> f64 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let mut dot = 0.0;
    let mut norm_a = 0.0;
    let mut norm_b = 0.0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        dot += x * y;
        norm_a += x * x;
        norm_b += y * y;
    }
    if norm_a == 0.0 || norm_b == 0.0 {
        0.0
    } else {
        dot / (norm_a.sqrt() * norm_b.sqrt())
    }
}

fn map_cosine_similarity(a: &IndexMap<String, f64>, b: &IndexMap<String, f64>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0;
    let mut norm_a = 0.0;
    let mut norm_b = 0.0;
    for (k, &va) in a {
        norm_a += va * va;
        if let Some(&vb) = b.get(k) {
            dot += va * vb;
        }
    }
    for &vb in b.values() {
        norm_b += vb * vb;
    }
    if norm_a == 0.0 || norm_b == 0.0 {
        0.0
    } else {
        dot / (norm_a.sqrt() * norm_b.sqrt())
    }
}

fn set_intersection(a: &IndexSet<String>, b: &IndexSet<String>) -> Vec<String> {
    if a.is_empty() || b.is_empty() {
        return Vec::new();
    }
    let (small, large) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    small
        .iter()
        .filter(|item| large.contains(*item))
        .cloned()
        .collect()
}

fn overlap_coefficient(a: &IndexSet<String>, b: &IndexSet<String>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let inter = set_intersection(a, b).len();
    inter as f64 / a.len().min(b.len()) as f64
}

fn jaccard_similarity(a: &IndexSet<String>, b: &IndexSet<String>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let (small, large) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    let inter = small.iter().filter(|item| large.contains(*item)).count();
    let union = a.len() + b.len() - inter;
    if union == 0 {
        0.0
    } else {
        inter as f64 / union as f64
    }
}

fn character_ngrams(messages: &[Message], n: usize) -> IndexSet<String> {
    let mut grams = IndexSet::new();
    for m in messages {
        let stripped = strip_noise(&m.content);
        let clean: String = stripped
            .nfkc()
            .collect::<String>()
            .to_lowercase()
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        let chars: Vec<char> = clean.chars().collect();
        if chars.len() < n {
            continue;
        }
        for w in chars.windows(n) {
            grams.insert(w.iter().collect());
            if grams.len() >= 4000 {
                return grams;
            }
        }
    }
    grams
}

fn extract_emojis(messages: &[Message]) -> (IndexSet<String>, IndexSet<String>) {
    let mut all = IndexSet::new();
    let mut custom = IndexSet::new();
    for m in messages {
        let content = truncate_utf8(&m.content, MAX_MESSAGE_CONTENT_BYTES);
        for mat in RE_CUSTOM_EMOJI.find_iter(content) {
            let s = mat.as_str().to_string();
            custom.insert(s.clone());
            all.insert(s);
        }
        let stripped = RE_CUSTOM_EMOJI.replace_all(content, " ");
        for ch in stripped.chars() {
            if is_extended_pictographic(ch) {
                all.insert(ch.to_string());
            }
        }
    }
    (all, custom)
}

fn extract_mentioned_users(
    messages: &[Message],
    exclude_ids: &HashSet<String>,
) -> IndexSet<String> {
    let mut targets = IndexSet::new();
    for m in messages {
        let content = truncate_utf8(&m.content, MAX_MESSAGE_CONTENT_BYTES);
        for cap in RE_MENTION_TARGET.captures_iter(content) {
            if let Some(id_m) = cap.get(1) {
                let id = id_m.as_str();
                if !exclude_ids.contains(id) {
                    targets.insert(id.to_string());
                }
            }
        }
    }
    targets
}

fn normalize_url_anchor(raw_url: &str) -> Option<String> {
    let trimmed = raw_url.trim_end_matches(|c| {
        matches!(
            c,
            ')' | '>' | '.' | ',' | '!' | '?' | '！' | '？' | '「' | '」' | '『' | '』'
        )
    });
    let u = Url::parse(trimmed).ok()?;
    let raw_host = u.host_str()?.to_lowercase();
    let host = raw_host
        .strip_prefix("www.")
        .unwrap_or(&raw_host)
        .strip_prefix("m.")
        .unwrap_or_else(|| raw_host.strip_prefix("www.").unwrap_or(&raw_host));
    if host.is_empty() || GENERIC_URL_HOSTS.contains(host) {
        return None;
    }
    let segments: Vec<String> = u
        .path()
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_lowercase())
        .collect();

    if host == "x.com" || host == "twitter.com" {
        if let Some(seg0) = segments.first() {
            if !matches!(
                seg0.as_str(),
                "i" | "home" | "search" | "explore" | "hashtag" | "intent" | "share"
            ) {
                return Some(format!("x.com/{seg0}"));
            }
        }
        return None;
    }
    if host == "youtube.com" {
        if let Some(seg0) = segments.first() {
            if seg0.starts_with('@') {
                return Some(format!("youtube.com/{seg0}"));
            }
            if (seg0 == "channel" || seg0 == "c") && segments.get(1).is_some() {
                return Some(format!("youtube.com/{seg0}/{}", segments[1]));
            }
        }
        for (k, v) in u.query_pairs() {
            if k == "v" && !v.is_empty() {
                return Some(format!("youtube.com/watch?v={}", v.to_lowercase()));
            }
        }
        return None;
    }
    if host == "youtu.be" {
        return segments.first().map(|s| format!("youtube.com/watch?v={s}"));
    }
    if host == "twitch.tv" || host == "github.com" {
        return Some(match segments.first() {
            Some(s) => format!("{host}/{s}"),
            None => host.to_string(),
        });
    }
    Some(host.to_string())
}

fn extract_url_domains(messages: &[Message]) -> IndexSet<String> {
    let mut domains = IndexSet::new();
    for m in messages {
        let content = truncate_utf8(&m.content, MAX_MESSAGE_CONTENT_BYTES);
        for mat in RE_RAW_URL.find_iter(content) {
            if let Some(anchor) = normalize_url_anchor(mat.as_str()) {
                domains.insert(anchor);
            }
        }
    }
    domains
}

fn extract_distinctive_tokens(messages: &[Message]) -> IndexSet<String> {
    let mut tokens = IndexSet::new();
    for m in messages {
        let stripped = strip_noise(&m.content);
        if stripped.is_empty() {
            continue;
        }
        let clean: String = stripped.nfkc().collect::<String>().to_lowercase();
        for mat in RE_DISTINCTIVE_TOK.find_iter(&clean) {
            let tok = mat.as_str();
            if COMMON_TOKENS.contains(tok) {
                continue;
            }
            tokens.insert(tok.to_string());
            if tokens.len() >= 500 {
                return tokens;
            }
        }
    }
    tokens
}

struct ServerCommonAnchors {
    tokens: HashSet<String>,
    emojis: HashSet<String>,
    mentions: HashSet<String>,
}

fn build_server_common_anchors(impostor_messages: Option<&[&[Message]]>) -> ServerCommonAnchors {
    let empty = ServerCommonAnchors {
        tokens: HashSet::new(),
        emojis: HashSet::new(),
        mentions: HashSet::new(),
    };
    let Some(lists) = impostor_messages else {
        return empty;
    };
    let valid: Vec<&[Message]> = lists.iter().copied().filter(|l| l.len() >= 2).collect();
    if valid.len() < 3 {
        return empty;
    }
    let mut token_df: IndexMap<String, usize> = IndexMap::new();
    let mut emoji_df: IndexMap<String, usize> = IndexMap::new();
    let mut mention_df: IndexMap<String, usize> = IndexMap::new();
    let empty_ex = HashSet::new();
    for msgs in &valid {
        for t in extract_distinctive_tokens(msgs) {
            *token_df.entry(t).or_insert(0) += 1;
        }
        for e in extract_emojis(msgs).0 {
            *emoji_df.entry(e).or_insert(0) += 1;
        }
        for u in extract_mentioned_users(msgs, &empty_ex) {
            *mention_df.entry(u).or_insert(0) += 1;
        }
    }
    let token_cut = ((valid.len() as f64 * 0.2).ceil() as usize).max(2);
    let emoji_cut = ((valid.len() as f64 * 0.25).ceil() as usize).max(2);
    let tokens = token_df
        .into_iter()
        .filter(|(_, df)| *df >= token_cut)
        .map(|(k, _)| k)
        .collect();
    let emojis = emoji_df
        .into_iter()
        .filter(|(_, df)| *df >= emoji_cut)
        .map(|(k, _)| k)
        .collect();
    let mentions = mention_df
        .into_iter()
        .filter(|(_, df)| *df >= 2)
        .map(|(k, _)| k)
        .collect();
    ServerCommonAnchors {
        tokens,
        emojis,
        mentions,
    }
}

fn extract_sentence_endings(messages: &[Message]) -> IndexMap<String, f64> {
    let mut endings: IndexMap<String, f64> = IndexMap::new();
    for m in messages {
        let clean: String = strip_noise(&m.content)
            .nfkc()
            .collect::<String>()
            .to_lowercase();
        for line in clean.split(&['\n', '。', '!', '?', '！', '？'][..]) {
            let trimmed = line
                .trim_end_matches(|c: char| {
                    c.is_whitespace()
                        || matches!(
                            c,
                            '、' | ','
                                | '.'
                                | '…'
                                | '~'
                                | '〜'
                                | 'ー'
                                | '「'
                                | '」'
                                | '『'
                                | '』'
                                | '('
                                | ')'
                                | '（'
                                | '）'
                        )
                })
                .trim();
            let chars: Vec<char> = trimmed.chars().collect();
            if chars.len() < 3 {
                continue;
            }
            let tail2: String = chars[chars.len() - 2..].iter().collect();
            *endings.entry(tail2).or_insert(0.0) += 1.0;
            if chars.len() >= 4 {
                let tail3: String = chars[chars.len() - 3..].iter().collect();
                *endings.entry(tail3).or_insert(0.0) += 1.5;
            }
        }
    }
    endings
}

fn analyze_activity_handover(msgs_a: &[Message], msgs_b: &[Message]) -> Option<i64> {
    if msgs_a.len() < 3 || msgs_b.len() < 3 {
        return None;
    }
    let times_a: Vec<i64> = msgs_a
        .iter()
        .filter_map(|m| parse_ts_ms(m.ts.as_deref()))
        .collect();
    let times_b: Vec<i64> = msgs_b
        .iter()
        .filter_map(|m| parse_ts_ms(m.ts.as_deref()))
        .collect();
    if times_a.len() < 3 || times_b.len() < 3 {
        return None;
    }
    let min_a = *times_a.iter().min()?;
    let max_a = *times_a.iter().max()?;
    let min_b = *times_b.iter().min()?;
    let max_b = *times_b.iter().max()?;
    let grace_ms = 5 * 60 * 1000;
    if min_a >= max_b - grace_ms {
        return Some((min_a - max_b).max(0));
    }
    if min_b >= max_a - grace_ms {
        return Some((min_b - max_a).max(0));
    }
    None
}

fn is_lower_alnum_or_underscore(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'
}

fn replace_non_w_english_tokens(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b < 0x80 && is_lower_alnum_or_underscore(b) {
            let prev_is_alnum = i > 0 && is_lower_alnum_or_underscore(bytes[i - 1]);
            let start = i;
            while i < bytes.len() && bytes[i] < 0x80 && is_lower_alnum_or_underscore(bytes[i]) {
                i += 1;
            }
            let run = &input[start..i];
            if !prev_is_alnum
                && bytes[start].is_ascii_lowercase()
                && (i - start) >= 3
                && !bytes[start..i].iter().all(|&c| c == b'w')
            {
                out.push('E');
            } else {
                out.push_str(run);
            }
        } else {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn distort_japanese_topic(text: &str) -> String {
    let base: String = strip_noise(text).nfkc().collect::<String>().to_lowercase();
    let s1 = RE_KANJI_RUN.replace_all(&base, "K");
    let s2 = RE_KATA_RUN.replace_all(&s1, "T");
    let s3 = replace_non_w_english_tokens(&s2);
    let s4 = RE_DIGITS_RUN.replace_all(&s3, "#");
    let s5 = RE_WHITESPACE_RUN.replace_all(&s4, " ");
    s5.trim().to_string()
}

fn ruzicka_similarity(
    map_a: &IndexMap<String, f64>,
    map_b: &IndexMap<String, f64>,
    subset: Option<&[String]>,
) -> f64 {
    if map_a.is_empty() || map_b.is_empty() {
        return 0.0;
    }
    let mut num = 0.0;
    let mut den = 0.0;
    if let Some(keys) = subset {
        for k in keys {
            let a = map_a.get(k).copied().unwrap_or(0.0);
            let b = map_b.get(k).copied().unwrap_or(0.0);
            if a == 0.0 && b == 0.0 {
                continue;
            }
            num += a.min(b);
            den += a.max(b);
        }
        return if den == 0.0 { 0.0 } else { num / den };
    }
    for (k, &a) in map_a {
        let b = map_b.get(k).copied().unwrap_or(0.0);
        num += a.min(b);
        den += a.max(b);
    }
    for (k, &b) in map_b {
        if !map_a.contains_key(k) {
            den += b;
        }
    }
    if den == 0.0 {
        0.0
    } else {
        num / den
    }
}

fn normalize_freq_map(counts: IndexMap<String, f64>) -> IndexMap<String, f64> {
    let total: f64 = counts.values().sum();
    if total <= 0.0 {
        return IndexMap::new();
    }
    counts.into_iter().map(|(k, v)| (k, v / total)).collect()
}

fn topic_agnostic_ngram_freq(messages: &[Message], n: usize) -> IndexMap<String, f64> {
    let mut counts: IndexMap<String, f64> = IndexMap::new();
    for m in messages {
        let distorted = distort_japanese_topic(&m.content);
        let clean = RE_WHITESPACE_RUN.replace_all(&distorted, " ");
        let chars: Vec<char> = clean.chars().collect();
        if chars.len() < n {
            continue;
        }
        for w in chars.windows(n) {
            let g: String = w.iter().collect();
            *counts.entry(g).or_insert(0.0) += 1.0;
            if counts.len() >= 3000 {
                break;
            }
        }
    }
    normalize_freq_map(counts)
}

fn extract_japanese_function_words(messages: &[Message]) -> (IndexMap<String, f64>, usize) {
    let mut counts: IndexMap<String, f64> = IndexMap::new();
    let mut hits = 0usize;
    for m in messages {
        let stripped = strip_noise(&m.content);
        if stripped.is_empty() {
            continue;
        }
        let clean: String = stripped.nfkc().collect::<String>().to_lowercase();
        for &fw in JAPANESE_FUNCTION_WORDS {
            let mut idx = 0;
            while let Some(pos) = clean[idx..].find(fw) {
                *counts.entry(fw.to_string()).or_insert(0.0) += 1.0;
                hits += 1;
                idx += pos + fw.len();
            }
        }
    }
    (normalize_freq_map(counts), hits)
}

fn deflate_raw_len(data: &[u8]) -> usize {
    let mut enc = DeflateEncoder::new(Vec::new(), Compression::new(9));
    if enc.write_all(data).is_err() {
        return 0;
    }
    enc.finish().map(|v| v.len()).unwrap_or(0)
}

fn compression_similarity(msgs_a: &[Message], msgs_b: &[Message]) -> Option<f64> {
    const MAX_BYTES: usize = 4096;
    const MIN_BYTES: usize = 120;
    if msgs_a.len() < 3 || msgs_b.len() < 3 {
        return None;
    }
    let text_a: String = msgs_a
        .iter()
        .map(|m| {
            strip_noise(&m.content)
                .nfkc()
                .collect::<String>()
                .to_lowercase()
        })
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let text_b: String = msgs_b
        .iter()
        .map(|m| {
            strip_noise(&m.content)
                .nfkc()
                .collect::<String>()
                .to_lowercase()
        })
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let full_a = text_a.as_bytes();
    let full_b = text_b.as_bytes();
    let len = full_a.len().min(full_b.len()).min(MAX_BYTES);
    if len < MIN_BYTES {
        return None;
    }
    let buf_a = &full_a[..len];
    let buf_b = &full_b[..len];
    let c_a = deflate_raw_len(buf_a);
    let c_b = deflate_raw_len(buf_b);
    if c_a == 0 || c_b == 0 {
        return None;
    }
    let mut ab = Vec::with_capacity(len * 2);
    ab.extend_from_slice(buf_a);
    ab.extend_from_slice(buf_b);
    let mut ba = Vec::with_capacity(len * 2);
    ba.extend_from_slice(buf_b);
    ba.extend_from_slice(buf_a);
    let c_ab = deflate_raw_len(&ab);
    let c_ba = deflate_raw_len(&ba);
    let c_joint = (c_ab + c_ba) as f64 / 2.0;
    let ncd = (c_joint - c_a.min(c_b) as f64) / c_a.max(c_b) as f64;
    Some((1.0 - ncd).clamp(0.0, 1.0))
}

fn combined_av_feature_map(messages: &[Message]) -> IndexMap<String, f64> {
    let mut out = IndexMap::new();
    for (k, v) in topic_agnostic_ngram_freq(messages, 3) {
        out.insert(format!("g:{k}"), v);
    }
    let (fws, _) = extract_japanese_function_words(messages);
    for (k, v) in fws {
        out.insert(format!("f:{k}"), v * 1.5);
    }
    let endings = extract_sentence_endings(messages);
    for (k, v) in normalize_freq_map(endings) {
        out.insert(format!("e:{k}"), v * 1.2);
    }
    out
}

fn hash_seed(s: &str) -> u32 {
    let mut h: u32 = 2166136261;
    for unit in s.encode_utf16() {
        h ^= unit as u32;
        h = h.wrapping_mul(16777619);
    }
    if h == 0 {
        1
    } else {
        h
    }
}

struct Mulberry32 {
    a: u32,
}

impl Mulberry32 {
    fn new(seed: u32) -> Self {
        Self { a: seed }
    }
    fn next_f64(&mut self) -> f64 {
        self.a = self.a.wrapping_add(0x6D2B79F5);
        let mut t = (self.a ^ (self.a >> 15)).wrapping_mul(1 | self.a);
        t = t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t)) ^ t;
        ((t ^ (t >> 14)) as f64) / 4294967296.0
    }
}

fn general_impostors_score(
    msgs_a: &[Message],
    msgs_b: &[Message],
    impostor_lists: Option<&[&[Message]]>,
    seed_key: &str,
) -> Option<(f64, usize)> {
    const ROUNDS: usize = 25;
    let lists = impostor_lists?;
    let valid: Vec<&[Message]> = lists
        .iter()
        .copied()
        .filter(|l| l.len() >= 3)
        .take(15)
        .collect();
    if msgs_a.len() < 3 || msgs_b.len() < 3 || valid.len() < 3 {
        return None;
    }
    let vec_a = combined_av_feature_map(msgs_a);
    let vec_b = combined_av_feature_map(msgs_b);
    if vec_a.len() < 10 || vec_b.len() < 10 {
        return None;
    }
    let imp_vecs: Vec<IndexMap<String, f64>> = valid
        .into_iter()
        .map(combined_av_feature_map)
        .filter(|m| m.len() >= 10)
        .collect();
    if imp_vecs.len() < 3 {
        return None;
    }

    let mut vocab_set: IndexSet<String> = IndexSet::new();
    for k in vec_a.keys().chain(vec_b.keys()) {
        vocab_set.insert(k.clone());
    }
    for iv in &imp_vecs {
        for k in iv.keys() {
            vocab_set.insert(k.clone());
        }
    }
    let vocab: Vec<String> = vocab_set.into_iter().collect();
    if vocab.len() < 12 {
        return None;
    }

    let mut rng = Mulberry32::new(hash_seed(seed_key));
    let mut wins = 0usize;
    let mut total_checks = 0usize;
    for _ in 0..ROUNDS {
        let mut subset = Vec::new();
        for tok in &vocab {
            if rng.next_f64() < 0.5 {
                subset.push(tok.clone());
            }
        }
        if subset.len() < 6 {
            continue;
        }
        let sim_ab = ruzicka_similarity(&vec_a, &vec_b, Some(&subset));
        let mut max_a_imp = -1.0_f64;
        let mut max_b_imp = -1.0_f64;
        for iv in &imp_vecs {
            let s_a = ruzicka_similarity(&vec_a, iv, Some(&subset));
            if s_a > max_a_imp {
                max_a_imp = s_a;
            }
            let s_b = ruzicka_similarity(&vec_b, iv, Some(&subset));
            if s_b > max_b_imp {
                max_b_imp = s_b;
            }
        }
        if sim_ab > max_a_imp {
            wins += 1;
        }
        if sim_ab > max_b_imp {
            wins += 1;
        }
        total_checks += 2;
    }
    if total_checks == 0 {
        None
    } else {
        Some((wins as f64 / total_checks as f64, imp_vecs.len()))
    }
}

fn extract_inter_event_times(messages: &[Message]) -> Vec<f64> {
    if messages.len() < 3 {
        return Vec::new();
    }
    let mut times: Vec<i64> = messages
        .iter()
        .filter_map(|m| parse_ts_ms(m.ts.as_deref()))
        .collect();
    times.sort_unstable();
    let mut iets = Vec::new();
    for w in times.windows(2) {
        let sec = (w[1] - w[0]) as f64 / 1000.0;
        if (1.0..=3600.0).contains(&sec) {
            iets.push(sec.log10());
        }
    }
    iets.sort_by(|a, b| a.total_cmp(b));
    iets
}

fn ks_similarity(sorted_a: &[f64], sorted_b: &[f64]) -> Option<f64> {
    if sorted_a.len() < 5 || sorted_b.len() < 5 {
        return None;
    }
    let n_a = sorted_a.len();
    let n_b = sorted_b.len();
    let mut i = 0usize;
    let mut j = 0usize;
    let mut max_diff = 0.0_f64;
    while i < n_a && j < n_b {
        let v = sorted_a[i].min(sorted_b[j]);
        while i < n_a && sorted_a[i] <= v {
            i += 1;
        }
        while j < n_b && sorted_b[j] <= v {
            j += 1;
        }
        let diff = (i as f64 / n_a as f64 - j as f64 / n_b as f64).abs();
        if diff > max_diff {
            max_diff = diff;
        }
    }
    Some((1.0 - max_diff).clamp(0.0, 1.0))
}

fn jensen_shannon_similarity(hist_a: &[usize; 24], hist_b: &[usize; 24]) -> f64 {
    let alpha = 0.25_f64;
    let n = 24.0_f64;
    let sum_a: f64 = hist_a.iter().sum::<usize>() as f64 + alpha * n;
    let sum_b: f64 = hist_b.iter().sum::<usize>() as f64 + alpha * n;
    if sum_a <= alpha * n || sum_b <= alpha * n {
        return 0.0;
    }
    let mut kl_a = 0.0;
    let mut kl_b = 0.0;
    for i in 0..24 {
        let p = (hist_a[i] as f64 + alpha) / sum_a;
        let q = (hist_b[i] as f64 + alpha) / sum_b;
        let m = 0.5 * (p + q);
        if p > 0.0 {
            kl_a += p * (p / m).log2();
        }
        if q > 0.0 {
            kl_b += q * (q / m).log2();
        }
    }
    let jsd = (0.5 * (kl_a + kl_b)).clamp(0.0, 1.0);
    1.0 - jsd.sqrt()
}

fn hour_histogram(messages: &[Message]) -> [usize; 24] {
    let mut hist = [0usize; 24];
    for m in messages {
        if let Some(h) = jst_hour_from_raw(m.ts.as_deref()) {
            hist[h] += 1;
        }
    }
    hist
}

fn channel_overlap(msgs_a: &[Message], msgs_b: &[Message]) -> (f64, f64, usize) {
    let set_a: IndexSet<String> = msgs_a
        .iter()
        .filter_map(|m| non_empty(m.channel_id.as_deref()).map(str::to_string))
        .collect();
    let set_b: IndexSet<String> = msgs_b
        .iter()
        .filter_map(|m| non_empty(m.channel_id.as_deref()).map(str::to_string))
        .collect();
    let shared = set_intersection(&set_a, &set_b).len();
    (
        jaccard_similarity(&set_a, &set_b),
        overlap_coefficient(&set_a, &set_b),
        shared,
    )
}

fn count_simultaneous_messages(msgs_a: &[Message], msgs_b: &[Message]) -> usize {
    if msgs_a.is_empty() || msgs_b.is_empty() {
        return 0;
    }
    let times_a: Vec<i64> = msgs_a
        .iter()
        .filter_map(|m| parse_ts_ms(m.ts.as_deref()))
        .collect();
    let times_b: Vec<i64> = msgs_b
        .iter()
        .filter_map(|m| parse_ts_ms(m.ts.as_deref()))
        .collect();
    let mut buckets: HashSet<i64> = HashSet::new();
    for ta in &times_a {
        for tb in &times_b {
            if (*ta - *tb).abs() <= SIMULTANEOUS_WINDOW_MS {
                buckets.insert((*ta).min(*tb).div_euclid(60_000));
                break;
            }
        }
    }
    buckets.len()
}

fn format_duration_ja(ms: i64) -> String {
    let mins = ((ms.max(0) as f64 / 60000.0).round() as i64).max(1);
    if mins < 60 {
        return format!("{mins}分");
    }
    let hours = (mins as f64 / 60.0).round() as i64;
    if hours < 48 {
        return format!("{hours}時間");
    }
    let days = (hours as f64 / 24.0).round() as i64;
    format!("{days}日")
}

fn normalize_for_repost(text: &str) -> String {
    let base: String = strip_noise(text).nfkc().collect::<String>().to_lowercase();
    RE_REPOST_STRIP.replace_all(&base, "").into_owned()
}

fn repost_text_similarity(text_a: &str, text_b: &str) -> f64 {
    let a = normalize_for_repost(text_a);
    let b = normalize_for_repost(text_b);
    if a.chars().count() < 6 || b.chars().count() < 6 {
        return 0.0;
    }
    if a == b {
        return 1.0;
    }
    dice_similarity(&a, &b)
}

fn delete_time_ms(m: &Message) -> Option<i64> {
    parse_ts_ms(m.event_ts.as_deref()).or_else(|| parse_ts_ms(m.ts.as_deref()))
}

struct DeleteRepostMatch {
    deletion_actor: String,
    similarity: f64,
    delta_ms: i64,
}

fn detect_cross_account_delete_repost(
    msgs_a: &[Message],
    msgs_b: &[Message],
) -> Vec<DeleteRepostMatch> {
    let mut matches = Vec::new();
    let mut scan = |deleted_src: &[Message], posted_src: &[Message]| {
        let deleted_list: Vec<&Message> = deleted_src
            .iter()
            .filter(|m| m.deleted && !m.content.is_empty())
            .collect();
        let posted_list: Vec<&Message> = posted_src
            .iter()
            .filter(|m| !m.content.is_empty())
            .collect();
        for del in deleted_list {
            let Some(del_at) = delete_time_ms(del) else {
                continue;
            };
            for post in &posted_list {
                let Some(post_at) = parse_ts_ms(post.ts.as_deref()) else {
                    continue;
                };
                let delta = post_at - del_at;
                if !(-30 * 1000..=CROSS_DELETE_REPOST_WINDOW_MS).contains(&delta) {
                    continue;
                }
                let sim = repost_text_similarity(&del.content, &post.content);
                if sim >= 0.75 {
                    matches.push(DeleteRepostMatch {
                        deletion_actor: del.deleted_by.clone().unwrap_or_else(|| "unknown".into()),
                        similarity: round3(sim),
                        delta_ms: delta.abs(),
                    });
                    break;
                }
            }
        }
    };
    scan(msgs_a, msgs_b);
    scan(msgs_b, msgs_a);
    matches.sort_by(|a, b| {
        b.similarity
            .total_cmp(&a.similarity)
            .then_with(|| a.delta_ms.cmp(&b.delta_ms))
    });
    matches
}

struct SelfDeleteSummary {
    deleted_count: usize,
    mod_deleted_count: usize,
    self_or_unknown_deleted_count: usize,
    rapid_delete_count: usize,
    self_delete_repost_count: usize,
    mod_deleted_repost_count: usize,
}

fn analyze_self_delete_behavior(messages: &[Message]) -> SelfDeleteSummary {
    let mut deleted_count = 0usize;
    let mut mod_deleted_count = 0usize;
    let mut self_or_unknown_deleted_count = 0usize;
    let mut rapid_delete_count = 0usize;
    let mut self_deleted_list = Vec::new();
    let mut mod_deleted_list = Vec::new();
    let mut live_list = Vec::new();

    for m in messages {
        if m.deleted {
            deleted_count += 1;
            if matches!(
                m.deleted_by.as_deref(),
                Some("moderator" | "bot" | "purge" | "bulk")
            ) {
                mod_deleted_count += 1;
                mod_deleted_list.push(m);
            } else {
                self_or_unknown_deleted_count += 1;
                self_deleted_list.push(m);
                let orig = parse_ts_ms(m.ts.as_deref());
                let del_at = parse_ts_ms(m.event_ts.as_deref());
                if let (Some(o), Some(d)) = (orig, del_at) {
                    if d >= o && (d - o) <= RAPID_DELETE_WINDOW_MS {
                        rapid_delete_count += 1;
                    }
                }
            }
        } else if !m.edited_before {
            live_list.push(m);
        }
    }

    let has_quick_repost = |del: &Message| -> bool {
        let Some(del_at) = delete_time_ms(del) else {
            return false;
        };
        live_list.iter().any(|post| {
            let Some(post_at) = parse_ts_ms(post.ts.as_deref()) else {
                return false;
            };
            post_at >= del_at - 10 * 1000 && (post_at - del_at) <= SELF_DELETE_REPOST_WINDOW_MS
        })
    };

    let self_delete_repost_count = self_deleted_list
        .into_iter()
        .filter(|d| has_quick_repost(d))
        .count();
    let mod_deleted_repost_count = mod_deleted_list
        .into_iter()
        .filter(|d| has_quick_repost(d))
        .count();

    SelfDeleteSummary {
        deleted_count,
        mod_deleted_count,
        self_or_unknown_deleted_count,
        rapid_delete_count,
        self_delete_repost_count,
        mod_deleted_repost_count,
    }
}

pub fn score_pair(item: &ScorePairItem, now_ms: i64) -> ScorePairResult {
    score_pair_with_tables(item, now_ms, &[], &[], &[])
}

pub fn score_pair_with_tables(
    item: &ScorePairItem,
    now_ms: i64,
    profiles: &[Profile],
    message_lists: &[Vec<Message>],
    centroids: &[Vec<f64>],
) -> ScorePairResult {
    let suspect_profile = item
        .suspect_profile_ref
        .and_then(|i| profiles.get(i))
        .or(item.suspect_profile.as_ref());
    let candidate_profile = item
        .candidate_profile_ref
        .and_then(|i| profiles.get(i))
        .or(item.candidate_profile.as_ref());
    let raw_suspect_messages: &[Message] = item
        .suspect_messages_ref
        .and_then(|i| message_lists.get(i))
        .map(Vec::as_slice)
        .unwrap_or(item.suspect_messages.as_slice());
    let suspect_messages =
        &raw_suspect_messages[..raw_suspect_messages.len().min(MAX_MESSAGES_PER_AUTHOR)];
    let raw_candidate_messages: &[Message] = item
        .candidate_messages_ref
        .and_then(|i| message_lists.get(i))
        .map(Vec::as_slice)
        .unwrap_or(item.candidate_messages.as_slice());
    let candidate_messages =
        &raw_candidate_messages[..raw_candidate_messages.len().min(MAX_MESSAGES_PER_AUTHOR)];
    let suspect_centroid: Option<&[f64]> = item
        .suspect_centroid_ref
        .and_then(|i| centroids.get(i))
        .or(item.suspect_centroid.as_ref())
        .map(Vec::as_slice)
        .filter(|c| c.len() <= MAX_CENTROID_DIM);
    let candidate_centroid: Option<&[f64]> = item
        .candidate_centroid_ref
        .and_then(|i| centroids.get(i))
        .or(item.candidate_centroid.as_ref())
        .map(Vec::as_slice)
        .filter(|c| c.len() <= MAX_CENTROID_DIM);
    let impostor_slices: Option<Vec<&[Message]>> =
        if let Some(refs) = item.impostor_messages_refs.as_ref() {
            Some(
                refs.iter()
                    .filter_map(|&i| message_lists.get(i).map(Vec::as_slice))
                    .take(MAX_IMPOSTOR_AUTHORS)
                    .map(|s| &s[..s.len().min(MAX_MESSAGES_PER_AUTHOR)])
                    .collect(),
            )
        } else {
            item.impostor_messages.as_ref().map(|lists| {
                lists
                    .iter()
                    .take(MAX_IMPOSTOR_AUTHORS)
                    .map(|v| &v[..v.len().min(MAX_MESSAGES_PER_AUTHOR)])
                    .collect()
            })
        };
    let impostor_messages: Option<&[&[Message]]> = impostor_slices.as_deref();

    let mut raw: f64 = 0.0;
    let mut signals: Vec<String> = Vec::new();
    let mut counter_signals: Vec<String> = Vec::new();

    let susp_gid = non_empty(suspect_profile.and_then(|p| p.guild_id.as_deref()));
    let cand_gid = non_empty(candidate_profile.and_then(|p| p.guild_id.as_deref()));
    let is_cross_guild = candidate_profile.is_some_and(|p| p.cross_guild)
        || suspect_profile.is_some_and(|p| p.cross_guild)
        || (susp_gid.is_some() && cand_gid.is_some() && susp_gid != cand_gid);

    let mut metrics = ScoreMetrics {
        cross_guild: is_cross_guild,
        ..ScoreMetrics::default()
    };

    let susp_status = suspect_profile.and_then(|p| p.status.as_deref());
    let cand_status = candidate_profile.and_then(|p| p.status.as_deref());
    let susp_is_mod = is_mod_status(susp_status);
    let cand_is_mod = is_mod_status(cand_status);
    let susp_is_former = susp_is_mod || susp_status == Some("left");
    let cand_is_former = cand_is_mod || cand_status == Some("left");

    let mut mod_profile: Option<&Profile> = None;
    let mut alt_profile: Option<&Profile> = suspect_profile;
    if cand_is_mod && !susp_is_mod {
        mod_profile = candidate_profile;
        alt_profile = suspect_profile;
    } else if susp_is_mod && !cand_is_mod {
        mod_profile = suspect_profile;
        alt_profile = candidate_profile;
    } else if cand_is_former && !susp_is_former {
        mod_profile = candidate_profile;
        alt_profile = suspect_profile;
    } else if susp_is_former && !cand_is_former {
        mod_profile = suspect_profile;
        alt_profile = candidate_profile;
    } else {
        let t_join_s = parse_ts_ms(suspect_profile.and_then(|p| p.joined_at.as_deref()));
        let t_join_c = parse_ts_ms(candidate_profile.and_then(|p| p.joined_at.as_deref()));
        let t_cre_s = parse_ts_ms(suspect_profile.and_then(|p| p.account_created_at.as_deref()));
        let t_cre_c = parse_ts_ms(candidate_profile.and_then(|p| p.account_created_at.as_deref()));
        if let (Some(js), Some(jc)) = (t_join_s, t_join_c) {
            if jc > js {
                mod_profile = if cand_is_former {
                    suspect_profile
                } else {
                    None
                };
                alt_profile = candidate_profile;
            } else if cand_is_former {
                mod_profile = candidate_profile;
                alt_profile = suspect_profile;
            }
        } else if t_join_s.is_none()
            && t_join_c.is_none()
            && t_cre_s.is_some()
            && t_cre_c.is_some()
            && t_cre_c > t_cre_s
        {
            mod_profile = if cand_is_former {
                suspect_profile
            } else {
                None
            };
            alt_profile = candidate_profile;
        } else if cand_is_former {
            mod_profile = candidate_profile;
            alt_profile = suspect_profile;
        }
    }

    let joined_at_ms = parse_ts_ms(alt_profile.and_then(|p| p.joined_at.as_deref()));
    let created_at_ms = parse_ts_ms(alt_profile.and_then(|p| p.account_created_at.as_deref()));
    let mod_status_at_ms = parse_ts_ms(mod_profile.and_then(|p| p.status_at.as_deref()));
    let mod_status = mod_profile.and_then(|p| p.status.as_deref());
    let mod_is_offender = is_mod_status(mod_status);

    // 1. BAN / kick / offender-role / leave timing proximity
    if let (Some(ja), Some(ms_at)) = (joined_at_ms, mod_status_at_ms) {
        let delta = ja - ms_at;
        metrics.timing_delta_ms = Some(delta);
        if delta >= -60 * 1000 {
            let clamped = delta.max(0);
            if mod_is_offender {
                let action_label = match mod_status {
                    Some("banned") => {
                        if is_cross_guild {
                            "他サーバーでのBAN"
                        } else {
                            "BAN"
                        }
                    }
                    Some("kicked") => "キック",
                    _ => "違反者ロール付与",
                };
                if clamped <= 2 * 3600 * 1000 {
                    raw += if is_cross_guild { 16.0 } else { 35.0 };
                    signals.push(format!(
                        "処分側（{action_label}）から{}後に他方が参加（極めて近接）",
                        format_duration_ja(clamped)
                    ));
                } else if clamped <= 24 * 3600 * 1000 {
                    raw += if is_cross_guild { 10.0 } else { 25.0 };
                    signals.push(format!(
                        "処分側（{action_label}）から{}後に他方が参加",
                        format_duration_ja(clamped)
                    ));
                } else if clamped <= 7 * 86400 * 1000 {
                    raw += if is_cross_guild { 5.0 } else { 15.0 };
                    signals.push(format!(
                        "処分側（{action_label}）から{}後に他方が参加",
                        format_duration_ja(clamped)
                    ));
                } else if clamped <= 30 * 86400 * 1000 {
                    raw += if is_cross_guild { 3.0 } else { 8.0 };
                    signals.push(format!(
                        "処分側（{action_label}）から{}後に他方が参加",
                        format_duration_ja(clamped)
                    ));
                }
            } else if mod_status == Some("left") && clamped <= 24 * 3600 * 1000 {
                raw += 12.0;
                signals.push(format!(
                    "一方の退出から{}以内に他方が参加",
                    format_duration_ja(clamped)
                ));
            }
        }
    }

    // 2. Account age at join & creation right after BAN/kick/offender-role
    if let Some(ca) = created_at_ms {
        let ref_time = joined_at_ms.unwrap_or(now_ms);
        let age_ms = (ref_time - ca).max(0);
        metrics.account_age_at_join_ms = Some(age_ms);
        if age_ms < 24 * 3600 * 1000 {
            raw += 20.0;
            signals.push(format!(
                "参加時点でアカウント作成から24時間未満（{}）",
                format_duration_ja(age_ms)
            ));
        } else if age_ms < 7 * 86400 * 1000 {
            raw += 12.0;
            signals.push(format!(
                "参加時点でアカウント作成から7日未満（{}）",
                format_duration_ja(age_ms)
            ));
        } else if age_ms < 30 * 86400 * 1000 {
            raw += 5.0;
            signals.push(format!(
                "参加時点でアカウント作成から30日未満（{}）",
                format_duration_ja(age_ms)
            ));
        }
        if mod_is_offender {
            if let Some(ms_at) = mod_status_at_ms {
                let created_after = ca - ms_at;
                if (-60 * 1000..=14 * 86400 * 1000).contains(&created_after) {
                    metrics.created_after_mod = true;
                    raw += if is_cross_guild { 5.0 } else { 10.0 };
                    signals.push(
                        if is_cross_guild {
                            "他サーバーでのBAN後に新規作成されたアカウント"
                        } else {
                            "BAN/キック/違反者ロール付与後に新規作成されたアカウント"
                        }
                        .to_string(),
                    );
                }
            }
        }
    }

    // 3. Invite code match (same server only)
    if !is_cross_guild {
        if let (Some(inv_s), Some(inv_c)) = (
            non_empty(suspect_profile.and_then(|p| p.invite_code.as_deref())),
            non_empty(candidate_profile.and_then(|p| p.invite_code.as_deref())),
        ) {
            if inv_s == inv_c {
                metrics.invite_match = true;
                raw += 15.0;
                signals.push(format!("同じ招待リンク（{inv_s}）から参加"));
            }
        }
    }

    // 4. Exact custom avatar hash match
    if let (Some(av_s), Some(av_c)) = (
        non_empty(suspect_profile.and_then(|p| p.avatar_hash.as_deref())),
        non_empty(candidate_profile.and_then(|p| p.avatar_hash.as_deref())),
    ) {
        if av_s == av_c {
            metrics.avatar_hash_match = true;
            raw += 35.0;
            signals.push("カスタムアバター画像ハッシュが完全一致".to_string());
        }
    }

    // 5. Name similarity
    let (name_score, name_pair) = name_similarity(suspect_profile, candidate_profile);
    metrics.name_similarity = round3(name_score);
    if let Some((na, nb)) = name_pair {
        if name_score >= 0.85 {
            raw += 30.0;
            signals.push(format!(
                "名前が非常に類似（{}%: {na} / {nb}）",
                round_pct(name_score)
            ));
        } else if name_score >= 0.65 {
            raw += 20.0;
            signals.push(format!(
                "名前が類似（{}%: {na} / {nb}）",
                round_pct(name_score)
            ));
        } else if name_score >= 0.45 {
            raw += 10.0;
            signals.push(format!(
                "名前に共通部分あり（{}%: {na} / {nb}）",
                round_pct(name_score)
            ));
        }
    }

    // 6. Behavioral & linguistic signals
    if suspect_messages.len() >= 3 && candidate_messages.len() >= 3 {
        let simultaneous = count_simultaneous_messages(suspect_messages, candidate_messages);
        metrics.simultaneous_minutes = simultaneous;
        let server_common = build_server_common_anchors(impostor_messages);

        if let (Some(sa), Some(sb)) = (
            extract_stylometry(suspect_messages),
            extract_stylometry(candidate_messages),
        ) {
            let stylo_sim = cosine_similarity(&sa, &sb);
            metrics.stylometry_similarity = Some(round3(stylo_sim));
            if stylo_sim >= 0.96 {
                raw += 12.0;
                signals.push(format!(
                    "文体・表記クセが高度に一致（類似度 {}%）",
                    round_pct(stylo_sim)
                ));
            } else if stylo_sim >= 0.92 {
                raw += 6.0;
                signals.push(format!(
                    "文体・表記クセが類似（類似度 {}%）",
                    round_pct(stylo_sim)
                ));
            }
        }

        let grams_a = character_ngrams(suspect_messages, 3);
        let grams_b = character_ngrams(candidate_messages, 3);
        if grams_a.len() >= 20 && grams_b.len() >= 20 {
            let ngram_sim = jaccard_similarity(&grams_a, &grams_b);
            metrics.ngram_similarity = Some(round3(ngram_sim));
            if ngram_sim >= 0.25 {
                raw += 18.0;
                signals.push(format!(
                    "表現・言い回しの重複が高い（3-gram Jaccard {}%）",
                    round_pct(ngram_sim)
                ));
            } else if ngram_sim >= 0.16 {
                raw += 10.0;
                signals.push(format!(
                    "表現・言い回しに共通点が多い（3-gram Jaccard {}%）",
                    round_pct(ngram_sim)
                ));
            } else if ngram_sim >= 0.10 {
                raw += 4.0;
                signals.push(format!(
                    "表現・言い回しに一部共通点あり（3-gram Jaccard {}%）",
                    round_pct(ngram_sim)
                ));
            }
        }

        let dist_a = topic_agnostic_ngram_freq(suspect_messages, 3);
        let dist_b = topic_agnostic_ngram_freq(candidate_messages, 3);
        if dist_a.len() >= 15 && dist_b.len() >= 15 {
            let gram_sim = ruzicka_similarity(&dist_a, &dist_b, None);
            metrics.topic_agnostic_grammar_sim = Some(round3(gram_sim));
            if gram_sim >= 0.35 {
                raw += 14.0;
                signals.push(format!(
                    "話題に依存しない文法骨格（助詞・語尾・句読点構造）が高度に一致（MinMax {}%）",
                    round_pct(gram_sim)
                ));
            } else if gram_sim >= 0.27 {
                raw += 7.0;
                signals.push(format!(
                    "話題に依存しない文法骨格が類似（MinMax {}%）",
                    round_pct(gram_sim)
                ));
            }
        }

        let (fw_freq_a, fw_hits_a) = extract_japanese_function_words(suspect_messages);
        let (fw_freq_b, fw_hits_b) = extract_japanese_function_words(candidate_messages);
        if fw_hits_a >= 4 && fw_hits_b >= 4 {
            let fw_sim = ruzicka_similarity(&fw_freq_a, &fw_freq_b, None);
            metrics.function_word_sim = Some(round3(fw_sim));
            if fw_sim >= 0.55 {
                raw += 12.0;
                signals.push(format!(
                    "日本語の助詞・接続語・機能語の使用分布が強く一致（MinMax {}%）",
                    round_pct(fw_sim)
                ));
            } else if fw_sim >= 0.42 {
                raw += 5.0;
                signals.push(format!(
                    "日本語の助詞・接続語・機能語の使用分布が類似（MinMax {}%）",
                    round_pct(fw_sim)
                ));
            }
        }

        if let Some(comp_sim) = compression_similarity(suspect_messages, candidate_messages) {
            metrics.compression_similarity = Some(round3(comp_sim));
            if comp_sim >= 0.34 {
                raw += 12.0;
                signals.push(format!(
                    "圧縮ベース文体類似度（COAV/NCD）が高い（{}%）",
                    round_pct(comp_sim)
                ));
            } else if comp_sim >= 0.26 {
                raw += 5.0;
                signals.push(format!(
                    "圧縮ベース文体類似度（COAV/NCD）に類似傾向（{}%）",
                    round_pct(comp_sim)
                ));
            }
        }

        if impostor_messages.is_some_and(|l| l.len() >= 3) {
            let seed_key = format!(
                "{}:{}",
                suspect_profile
                    .and_then(|p| non_empty(p.user_id.as_deref()))
                    .unwrap_or("a"),
                candidate_profile
                    .and_then(|p| non_empty(p.user_id.as_deref()))
                    .unwrap_or("b")
            );
            if let Some((gi_score, gi_count)) = general_impostors_score(
                suspect_messages,
                candidate_messages,
                impostor_messages,
                &seed_key,
            ) {
                metrics.impostors_score = Some(round3(gi_score));
                metrics.impostors_count = gi_count;
                if gi_score >= 0.75 {
                    raw += 24.0;
                    signals.push(format!(
                        "General Impostors 統計検定でサーバー内他発言者（{gi_count}人）を上回る独自文体一致（勝率 {}%）",
                        round_pct(gi_score)
                    ));
                } else if gi_score >= 0.55 {
                    raw += 15.0;
                    signals.push(format!(
                        "General Impostors 統計検定で有力な文体一致（勝率 {}%／比較 {gi_count}人）",
                        round_pct(gi_score)
                    ));
                } else if gi_score >= 0.40 {
                    raw += 6.0;
                    signals.push(format!(
                        "General Impostors 統計検定でやや類似（勝率 {}%／比較 {gi_count}人）",
                        round_pct(gi_score)
                    ));
                } else if gi_score <= 0.08 && gi_count >= 4 {
                    if name_score < 0.45 && !metrics.avatar_hash_match {
                        raw -= 22.0;
                    }
                    counter_signals.push(format!(
                        "サーバー内他発言者（{gi_count}人）と比較した General Impostors 検定では文体の独自一致が低い（勝率 {}%）",
                        round_pct(gi_score)
                    ));
                } else if gi_score <= 0.15 && gi_count >= 4 {
                    if name_score < 0.45 && !metrics.avatar_hash_match {
                        raw -= 12.0;
                    }
                    counter_signals.push(format!(
                        "サーバー内他発言者（{gi_count}人）と比較した General Impostors 検定では文体の一意性が低い（勝率 {}%）",
                        round_pct(gi_score)
                    ));
                }
            }
        }

        // Distinctive vocab overlap
        let raw_tok_a = extract_distinctive_tokens(suspect_messages);
        let raw_tok_b = extract_distinctive_tokens(candidate_messages);
        let tok_a: IndexSet<String> = if server_common.tokens.is_empty() {
            raw_tok_a
        } else {
            raw_tok_a
                .into_iter()
                .filter(|t| !server_common.tokens.contains(t))
                .collect()
        };
        let tok_b: IndexSet<String> = if server_common.tokens.is_empty() {
            raw_tok_b
        } else {
            raw_tok_b
                .into_iter()
                .filter(|t| !server_common.tokens.contains(t))
                .collect()
        };
        if tok_a.len() >= 4 && tok_b.len() >= 4 {
            let shared_tok = set_intersection(&tok_a, &tok_b);
            let tok_overlap = overlap_coefficient(&tok_a, &tok_b);
            metrics.distinctive_vocab_overlap = Some(round3(tok_overlap));
            metrics.shared_tokens = shared_tok.iter().take(8).cloned().collect();
            if shared_tok.len() >= 5 && tok_overlap >= 0.25 {
                raw += 12.0;
                signals.push(format!(
                    "固有語彙・キーワードの重複が高い（{}語一致: {}）",
                    shared_tok.len(),
                    shared_tok
                        .iter()
                        .take(4)
                        .cloned()
                        .collect::<Vec<_>>()
                        .join("・")
                ));
            } else if shared_tok.len() >= 3 && tok_overlap >= 0.20 {
                raw += 6.0;
                signals.push(format!(
                    "固有語彙・キーワードに共通点あり（{}語一致: {}）",
                    shared_tok.len(),
                    shared_tok
                        .iter()
                        .take(4)
                        .cloned()
                        .collect::<Vec<_>>()
                        .join("・")
                ));
            }
        }

        // Sentence endings
        let end_a = extract_sentence_endings(suspect_messages);
        let end_b = extract_sentence_endings(candidate_messages);
        if end_a.len() >= 4 && end_b.len() >= 4 {
            let end_sim = map_cosine_similarity(&end_a, &end_b);
            metrics.ending_similarity = Some(round3(end_sim));
            if end_sim >= 0.70 {
                raw += 10.0;
                signals.push(format!(
                    "語尾・文末表現のクセが強く一致（類似度 {}%）",
                    round_pct(end_sim)
                ));
            } else if end_sim >= 0.52 {
                raw += 4.0;
                signals.push(format!(
                    "語尾・文末表現のクセが類似（類似度 {}%）",
                    round_pct(end_sim)
                ));
            }
        }

        // Emojis
        let (all_ea, custom_ea) = extract_emojis(suspect_messages);
        let (all_eb, custom_eb) = extract_emojis(candidate_messages);
        let filter_set = |s: IndexSet<String>| -> IndexSet<String> {
            if server_common.emojis.is_empty() {
                s
            } else {
                s.into_iter()
                    .filter(|e| !server_common.emojis.contains(e))
                    .collect()
            }
        };
        let fa_all = filter_set(all_ea);
        let fb_all = filter_set(all_eb);
        let fa_cust = filter_set(custom_ea);
        let fb_cust = filter_set(custom_eb);
        if !fa_all.is_empty() && !fb_all.is_empty() {
            let shared_all = set_intersection(&fa_all, &fb_all);
            let shared_cust = set_intersection(&fa_cust, &fb_cust);
            let emoji_overlap = overlap_coefficient(&fa_all, &fb_all);
            metrics.shared_emojis = shared_all.iter().take(6).cloned().collect();
            if shared_cust.len() >= 2 || (shared_all.len() >= 3 && emoji_overlap >= 0.4) {
                raw += 10.0;
                signals.push(format!(
                    "よく使う絵文字・スタンプが一致（{}種共通）",
                    shared_all.len()
                ));
            } else if shared_all.len() >= 2 && emoji_overlap >= 0.35 {
                raw += 5.0;
                signals.push(format!(
                    "使用絵文字に共通点あり（{}種共通）",
                    shared_all.len()
                ));
            }
        }

        // Mentioned users
        let mut ex_ids: HashSet<String> = server_common.mentions;
        if let Some(uid) = suspect_profile.and_then(|p| non_empty(p.user_id.as_deref())) {
            ex_ids.insert(uid.to_string());
        }
        if let Some(uid) = candidate_profile.and_then(|p| non_empty(p.user_id.as_deref())) {
            ex_ids.insert(uid.to_string());
        }
        let targets_a = extract_mentioned_users(suspect_messages, &ex_ids);
        let targets_b = extract_mentioned_users(candidate_messages, &ex_ids);
        if !targets_a.is_empty() && !targets_b.is_empty() {
            let shared_targets = set_intersection(&targets_a, &targets_b);
            metrics.shared_mention_targets = shared_targets.iter().take(5).cloned().collect();
            if shared_targets.len() >= 2 {
                raw += 10.0;
                signals.push(format!(
                    "同じ特定メンバー（{}名）へのメンション・絡みが重複",
                    shared_targets.len()
                ));
            }
        }

        // URL domains
        let dom_a = extract_url_domains(suspect_messages);
        let dom_b = extract_url_domains(candidate_messages);
        if !dom_a.is_empty() && !dom_b.is_empty() {
            let shared_dom = set_intersection(&dom_a, &dom_b);
            metrics.shared_url_domains = shared_dom.iter().take(5).cloned().collect();
            if shared_dom.len() >= 2 {
                raw += 14.0;
                signals.push(format!(
                    "同じ外部URL・リンク先を複数共有（{}）",
                    shared_dom
                        .iter()
                        .take(3)
                        .cloned()
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            } else if shared_dom.len() == 1 {
                raw += 8.0;
                signals.push(format!("同じ外部URL・リンク先を共有（{}）", shared_dom[0]));
            }
        }

        // Circadian 24h JST
        if suspect_messages.len() >= 5 && candidate_messages.len() >= 5 {
            let hour_sim = jensen_shannon_similarity(
                &hour_histogram(suspect_messages),
                &hour_histogram(candidate_messages),
            );
            metrics.hour_similarity = Some(round3(hour_sim));
            if hour_sim >= 0.82 {
                raw += 6.0;
                signals.push(format!(
                    "活動時間帯分布（JST・JSD類似度 {}%）が強く一致",
                    round_pct(hour_sim)
                ));
            } else if hour_sim >= 0.72 {
                raw += 3.0;
                signals.push(format!(
                    "活動時間帯分布（JST・JSD類似度 {}%）が類似",
                    round_pct(hour_sim)
                ));
            }
        }

        // Inter-Event Time KS
        let iet_a = extract_inter_event_times(suspect_messages);
        let iet_b = extract_inter_event_times(candidate_messages);
        if let Some(iet_sim) = ks_similarity(&iet_a, &iet_b) {
            metrics.iet_ks_similarity = Some(round3(iet_sim));
            if iet_sim >= 0.86 {
                raw += 5.0;
                signals.push(format!(
                    "投稿間隔（Inter-Event Time）のリズム分布が一致（KS類似度 {}%）",
                    round_pct(iet_sim)
                ));
            } else if iet_sim >= 0.76 {
                raw += 2.0;
                signals.push(format!(
                    "投稿間隔（Inter-Event Time）のリズム分布が類似（KS類似度 {}%）",
                    round_pct(iet_sim)
                ));
            }
        }

        // Channel overlap (same guild)
        if !is_cross_guild {
            let (score, ov_coeff, shared_cnt) =
                channel_overlap(suspect_messages, candidate_messages);
            metrics.channel_overlap = Some(round3(score));
            if shared_cnt >= 3 && (score >= 0.5 || ov_coeff >= 0.75) {
                raw += 5.0;
                signals.push(format!(
                    "よく発言するチャンネルが強く重複（{shared_cnt}チャンネル）"
                ));
            } else if shared_cnt >= 2 && score >= 0.5 {
                raw += 3.0;
                signals.push(format!(
                    "よく発言するチャンネルが重複（{shared_cnt}チャンネル）"
                ));
            }
        }

        // Activity handover
        if simultaneous == 0 && (susp_is_former || cand_is_former) {
            if let Some(gap_ms) = analyze_activity_handover(suspect_messages, candidate_messages) {
                metrics.handover_gap_ms = Some(gap_ms);
                if gap_ms <= 24 * 3600 * 1000 {
                    raw += if is_cross_guild { 10.0 } else { 18.0 };
                    signals.push(format!(
                        "活動期間の入れ替わりを検知（一方の最終発言から{}後に他方が活動開始・重複なし）",
                        format_duration_ja(gap_ms.max(60_000))
                    ));
                } else if gap_ms <= 7 * 86400 * 1000 {
                    raw += if is_cross_guild { 6.0 } else { 12.0 };
                    signals.push(format!(
                        "活動期間の入れ替わりあり（一方の停止から{}後に他方が活動開始・重複なし）",
                        format_duration_ja(gap_ms)
                    ));
                } else if gap_ms <= 30 * 86400 * 1000 {
                    raw += if is_cross_guild { 4.0 } else { 8.0 };
                    signals.push(format!(
                        "処分・退出側の活動停止後に他方が活動開始（間隔 {}・重複なし）",
                        format_duration_ja(gap_ms)
                    ));
                }
            }
        }

        // Embedding similarity
        if let (Some(ca), Some(cb)) = (suspect_centroid, candidate_centroid) {
            if !ca.is_empty() && !cb.is_empty() {
                let emb_sim = cosine_similarity(ca, cb);
                metrics.embedding_similarity = Some(round3(emb_sim));
                if emb_sim >= 0.90 {
                    raw += 16.0;
                    signals.push(format!(
                        "発言内容の意味ベクトルが極めて類似（{}%）",
                        round_pct(emb_sim)
                    ));
                } else if emb_sim >= 0.84 {
                    raw += 10.0;
                    signals.push(format!(
                        "発言内容の意味ベクトルが強く類似（{}%）",
                        round_pct(emb_sim)
                    ));
                } else if emb_sim >= 0.78 {
                    raw += 5.0;
                    signals.push(format!(
                        "発言内容の意味ベクトルが類似（{}%）",
                        round_pct(emb_sim)
                    ));
                }
            }
        }

        // Anti-false-positive penalty
        if simultaneous >= 3 {
            raw -= 30.0;
            counter_signals.push(format!(
                "同時刻（15秒以内）に {simultaneous} 回以上やり取りしており、別人の可能性が高い"
            ));
        } else if simultaneous >= 2 {
            raw -= 15.0;
            counter_signals.push(format!(
                "同時刻（15秒以内）に {simultaneous} 回のやり取りあり"
            ));
        } else if simultaneous >= 1 {
            raw -= 8.0;
            counter_signals.push(format!("同時刻（15秒以内）に {simultaneous} 回の発言あり"));
        }
    }

    // 7. Delete-and-repost anti-evasion
    let cross_del = detect_cross_account_delete_repost(suspect_messages, candidate_messages);
    metrics.cross_account_delete_reposts = cross_del.len();
    if let Some(best) = cross_del.first() {
        raw += 45.0;
        let del_kind = match best.deletion_actor.as_str() {
            "moderator" => "モデレーター削除→別アカウントで再投稿",
            "bot" => "Bot削除→別アカウントで再投稿",
            "purge" => "検索削除→別アカウントで再投稿",
            "bulk" => "一括削除→別アカウントで再投稿",
            "self" => "本人削除→別アカウントで再投稿",
            _ => "削除→別アカウントで再投稿",
        };
        signals.push(format!(
            "アカウント間での「{del_kind}」を検知（{}以内に類似度{}%の内容を再投稿）",
            format_duration_ja(best.delta_ms.max(60_000)),
            round_pct(best.similarity)
        ));
    }

    let susp_del = analyze_self_delete_behavior(suspect_messages);
    let cand_del = analyze_self_delete_behavior(candidate_messages);
    metrics.deleted_message_count = susp_del.deleted_count + cand_del.deleted_count;
    metrics.mod_deleted_message_count = susp_del.mod_deleted_count + cand_del.mod_deleted_count;
    metrics.self_delete_repost_count = susp_del.self_delete_repost_count;
    metrics.rapid_delete_count = susp_del.rapid_delete_count;
    metrics.mod_deleted_repost_count = susp_del.mod_deleted_repost_count;
    if susp_del.self_delete_repost_count >= 2 || susp_del.rapid_delete_count >= 3 {
        if raw >= 15.0 {
            raw += 8.0;
        }
        signals.push(format!(
            "調査対象に本人削除→再投稿・投稿直後の自己削除を複数回確認（本人削除等 {} 件 / 履歴隠滅・検知回避の傾向）",
            susp_del.self_or_unknown_deleted_count
        ));
    }
    if susp_del.mod_deleted_count > 0 || cand_del.mod_deleted_count > 0 {
        let mut parts = Vec::new();
        if susp_del.mod_deleted_count > 0 {
            parts.push(format!("調査対象 {} 件", susp_del.mod_deleted_count));
        }
        if cand_del.mod_deleted_count > 0 {
            parts.push(format!("候補 {} 件", cand_del.mod_deleted_count));
        }
        signals.push(format!(
            "モデレーターによる削除済み発言を照合対象に含めています（{}）",
            parts.join("・")
        ));
    }

    // Cross-guild anti-false-positive gate
    if is_cross_guild {
        let has_identity_link = metrics.avatar_hash_match || metrics.name_similarity >= 0.45;
        let has_behavioral_link = metrics.stylometry_similarity.is_some_and(|v| v >= 0.82)
            || metrics.ngram_similarity.is_some_and(|v| v >= 0.10)
            || metrics
                .topic_agnostic_grammar_sim
                .is_some_and(|v| v >= 0.25)
            || metrics.function_word_sim.is_some_and(|v| v >= 0.72)
            || metrics.compression_similarity.is_some_and(|v| v >= 0.22)
            || metrics.impostors_score.is_some_and(|v| v >= 0.55)
            || metrics.distinctive_vocab_overlap.is_some_and(|v| v >= 0.08)
            || metrics.ending_similarity.is_some_and(|v| v >= 0.70)
            || metrics.shared_emojis.len() >= 2
            || metrics.shared_mention_targets.len() >= 2
            || !metrics.shared_url_domains.is_empty()
            || metrics.embedding_similarity.is_some_and(|v| v >= 0.70)
            || metrics.cross_account_delete_reposts > 0;

        if !has_identity_link && !has_behavioral_link {
            raw = raw.min(25.0);
        } else if raw >= 25.0 {
            let src_guild_name = candidate_profile
                .and_then(|p| non_empty(p.guild_name.as_deref()))
                .or_else(|| candidate_profile.and_then(|p| non_empty(p.guild_id.as_deref())))
                .or_else(|| suspect_profile.and_then(|p| non_empty(p.guild_name.as_deref())))
                .or_else(|| suspect_profile.and_then(|p| non_empty(p.guild_id.as_deref())))
                .unwrap_or("他サーバー");
            signals.push(format!(
                "他サーバー「{src_guild_name}」でBAN済みのアカウントとの類似一致"
            ));
        }
    }

    let score = (raw.round() as i32).clamp(0, 100);
    ScorePairResult {
        id: item.id.clone(),
        score,
        signals,
        counter_signals,
        metrics,
    }
}

pub fn score_batch(req: &ScoreBatchRequest) -> ScoreBatchResponse {
    let started = Instant::now();
    let items = if req.items.len() > MAX_SCORE_BATCH_ITEMS {
        &req.items[..MAX_SCORE_BATCH_ITEMS]
    } else {
        &req.items
    };
    let results: Vec<ScorePairResult> = if items.len() <= 1 {
        items
            .iter()
            .map(|it| {
                score_pair_with_tables(
                    it,
                    req.now_ms,
                    &req.profiles,
                    &req.message_lists,
                    &req.centroids,
                )
            })
            .collect()
    } else {
        items
            .par_iter()
            .map(|it| {
                score_pair_with_tables(
                    it,
                    req.now_ms,
                    &req.profiles,
                    &req.message_lists,
                    &req.centroids,
                )
            })
            .collect()
    };
    ScoreBatchResponse {
        results,
        elapsed_ms: started.elapsed().as_millis() as u64,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_msg(author: &str, content: &str, ts: &str, ch: &str) -> Message {
        Message {
            author_id: Some(author.to_string()),
            channel_id: Some(ch.to_string()),
            content: content.to_string(),
            ts: Some(ts.to_string()),
            ..Default::default()
        }
    }

    #[test]
    fn name_similarity_handles_japanese_suffixes() {
        assert!((string_name_similarity("わかから", "ワカカラ_sub2") - 0.92).abs() < 1e-6);
        assert!((string_name_similarity("たろう本垢", "たろう別垢") - 0.92).abs() < 1e-6);
        assert!(string_name_similarity("completely_other", "another_user") < 0.45);
    }

    #[test]
    fn text_distortion_preserves_particles_and_kusa() {
        let out = distort_japanese_topic(
            "昨日のヴァロラントの配信でdiscord見ながら草www https://example.com",
        );
        assert!(out.contains('K'));
        assert!(out.contains('T'));
        assert!(out.contains('E'));
        assert!(out.contains("草www"));
        assert!(!out.contains("https"));
    }

    #[test]
    fn same_guild_ban_evasion_scores_high() {
        let cand = Profile {
            guild_id: Some("100".into()),
            user_id: Some("111".into()),
            username: Some("wakokara".into()),
            status: Some("banned".into()),
            status_at: Some("2026-12-01T10:00:00Z".into()),
            invite_code: Some("inv123".into()),
            ..Default::default()
        };
        let susp = Profile {
            guild_id: Some("100".into()),
            user_id: Some("222".into()),
            username: Some("wakokara_sub".into()),
            status: Some("active".into()),
            account_created_at: Some("2026-12-01T10:20:00Z".into()),
            joined_at: Some("2026-12-01T10:30:00Z".into()),
            invite_code: Some("inv123".into()),
            ..Default::default()
        };
        let req = ScorePairItem {
            id: "1".into(),
            suspect_profile: Some(susp),
            candidate_profile: Some(cand),
            suspect_messages: vec![
                mk_msg(
                    "222",
                    "マジそれなｗ https://x.com/testuser/status/1",
                    "2026-12-01T10:35:00Z",
                    "c1",
                ),
                mk_msg(
                    "222",
                    "やっぱヴァロラント最高だわｗ",
                    "2026-12-01T10:35:10Z",
                    "c1",
                ),
                mk_msg(
                    "222",
                    "というかさっきの配信見ました？w",
                    "2026-12-01T10:36:00Z",
                    "c1",
                ),
            ],
            candidate_messages: vec![
                mk_msg(
                    "111",
                    "マジそれなｗ https://x.com/testuser/status/9",
                    "2026-11-30T10:00:00Z",
                    "c1",
                ),
                mk_msg(
                    "111",
                    "やっぱヴァロラント面白いだわｗ",
                    "2026-11-30T10:00:10Z",
                    "c1",
                ),
                mk_msg(
                    "111",
                    "というか昨日の配信見ました？w",
                    "2026-11-30T10:01:00Z",
                    "c1",
                ),
            ],
            suspect_centroid: None,
            candidate_centroid: None,
            impostor_messages: None,
            ..Default::default()
        };
        let res = score_pair(&req, parse_ts_ms(Some("2026-12-01T12:00:00Z")).unwrap());
        assert!(res.score >= 80, "expected score >= 80, got {}", res.score);
        assert!(res.metrics.invite_match);
        assert!(res.metrics.created_after_mod);
        assert_eq!(res.metrics.shared_url_domains, vec!["x.com/testuser"]);
    }

    #[test]
    fn simultaneous_messages_penalize_innocent_pair() {
        let p1 = Profile {
            guild_id: Some("100".into()),
            user_id: Some("1".into()),
            username: Some("alice".into()),
            status: Some("active".into()),
            ..Default::default()
        };
        let p2 = Profile {
            guild_id: Some("100".into()),
            user_id: Some("2".into()),
            username: Some("bob".into()),
            status: Some("active".into()),
            ..Default::default()
        };
        let req = ScorePairItem {
            id: "sim".into(),
            suspect_profile: Some(p1),
            candidate_profile: Some(p2),
            suspect_messages: vec![
                mk_msg("1", "おはよう", "2026-12-01T01:00:00Z", "c1"),
                mk_msg("1", "なるほどね", "2026-12-01T02:00:00Z", "c1"),
                mk_msg("1", "了解です", "2026-12-01T03:00:00Z", "c1"),
            ],
            candidate_messages: vec![
                mk_msg("2", "おはよー！", "2026-12-01T01:00:05Z", "c1"),
                mk_msg("2", "そうなんだよ", "2026-12-01T02:00:05Z", "c1"),
                mk_msg("2", "おけまる", "2026-12-01T03:00:05Z", "c1"),
            ],
            suspect_centroid: None,
            candidate_centroid: None,
            impostor_messages: None,
            ..Default::default()
        };
        let res = score_pair(&req, parse_ts_ms(Some("2026-12-01T12:00:00Z")).unwrap());
        assert_eq!(res.metrics.simultaneous_minutes, 3);
        assert_eq!(res.score, 0);
        assert!(!res.counter_signals.is_empty());
    }

    #[test]
    fn cross_guild_gate_caps_unrelated_young_account() {
        let susp = Profile {
            guild_id: Some("200".into()),
            user_id: Some("1".into()),
            username: Some("brandnew_user".into()),
            account_created_at: Some("2026-12-01T10:10:00Z".into()),
            joined_at: Some("2026-12-01T10:30:00Z".into()),
            status: Some("active".into()),
            ..Default::default()
        };
        let cand = Profile {
            guild_id: Some("999".into()),
            guild_name: Some("OtherGuild".into()),
            cross_guild: true,
            user_id: Some("2".into()),
            username: Some("completely_unrelated_ban".into()),
            status: Some("banned".into()),
            status_at: Some("2026-12-01T10:00:00Z".into()),
            ..Default::default()
        };
        let req = ScorePairItem {
            id: "cg".into(),
            suspect_profile: Some(susp),
            candidate_profile: Some(cand),
            suspect_messages: vec![],
            candidate_messages: vec![],
            suspect_centroid: None,
            candidate_centroid: None,
            impostor_messages: None,
            ..Default::default()
        };
        let res = score_pair(&req, parse_ts_ms(Some("2026-12-01T12:00:00Z")).unwrap());
        assert!(res.metrics.cross_guild);
        assert!(
            res.score <= 25,
            "cross-guild gate should cap at 25, got {}",
            res.score
        );
    }

    #[test]
    fn delete_repost_and_coav_and_impostors_work() {
        let susp = Profile {
            guild_id: Some("100".into()),
            user_id: Some("1".into()),
            status: Some("active".into()),
            ..Default::default()
        };
        let cand = Profile {
            guild_id: Some("100".into()),
            user_id: Some("2".into()),
            status: Some("kicked".into()),
            status_at: Some("2026-12-01T10:00:00Z".into()),
            ..Default::default()
        };
        let m_del = Message {
            author_id: Some("2".into()),
            channel_id: Some("c1".into()),
            content: "これはモデレーターに消された荒らし投稿の原文そのままです".into(),
            ts: Some("2026-12-01T09:50:00Z".into()),
            deleted: true,
            deleted_by: Some("moderator".into()),
            event_ts: Some("2026-12-01T09:51:00Z".into()),
            ..Default::default()
        };
        let m_repost = mk_msg(
            "1",
            "これはモデレーターに消された荒らし投稿の原文そのままです",
            "2026-12-01T09:53:00Z",
            "c1",
        );
        let filler_a = [
            mk_msg(
                "1",
                "なんだよそれ、マジで意味がわからないんですけどね〜！",
                "2026-12-01T09:54:00Z",
                "c1",
            ),
            mk_msg(
                "1",
                "というか普通に考えてそれはおかしいと思うんですよね〜",
                "2026-12-01T09:55:00Z",
                "c1",
            ),
            mk_msg(
                "1",
                "まあ一応確認しておくけど、それでいいんですかね〜？",
                "2026-12-01T09:56:00Z",
                "c1",
            ),
            mk_msg(
                "1",
                "個人的にそれはありえないと思うんだよね〜www",
                "2026-12-01T09:57:00Z",
                "c1",
            ),
        ];
        let filler_b = [
            mk_msg(
                "2",
                "なんだよこれ、マジで意味がわからないんですけどね〜！",
                "2026-11-30T09:54:00Z",
                "c1",
            ),
            mk_msg(
                "2",
                "というか普通に考えてこれもおかしな話なんですよね〜",
                "2026-11-30T09:55:00Z",
                "c1",
            ),
            mk_msg(
                "2",
                "まあ一応確認したけど、それで大丈夫なんですかね〜？",
                "2026-11-30T09:56:00Z",
                "c1",
            ),
            mk_msg(
                "2",
                "個人的にこれはありえないと感じるんだよね〜www",
                "2026-11-30T09:57:00Z",
                "c1",
            ),
        ];
        let mut msgs_a = vec![m_repost];
        msgs_a.extend(filler_a);
        let mut msgs_b = vec![m_del];
        msgs_b.extend(filler_b);

        let imp = vec![
            vec![
                mk_msg(
                    "i1",
                    "Hello everyone today is nice weather in Tokyo city.",
                    "2026-11-01T01:00:00Z",
                    "c2",
                ),
                mk_msg(
                    "i1",
                    "Please check the pinned documentation before posting questions.",
                    "2026-11-01T02:00:00Z",
                    "c2",
                ),
                mk_msg(
                    "i1",
                    "Anyone playing chess tonight at 9pm JST?",
                    "2026-11-01T03:00:00Z",
                    "c2",
                ),
            ],
            vec![
                mk_msg(
                    "i2",
                    "本日のメンテナンスのお知らせです。23時頃まで続きます。",
                    "2026-11-02T01:00:00Z",
                    "c2",
                ),
                mk_msg(
                    "i2",
                    "ご協力よろしくお願いいたします。質問は運営まで。",
                    "2026-11-02T02:00:00Z",
                    "c2",
                ),
                mk_msg(
                    "i2",
                    "システムアップデートが完了しました。再ログインしてください。",
                    "2026-11-02T03:00:00Z",
                    "c2",
                ),
            ],
            vec![
                mk_msg(
                    "i3",
                    "昨日のアニメの作画すごすぎて感動した！！！",
                    "2026-11-03T01:00:00Z",
                    "c2",
                ),
                mk_msg(
                    "i3",
                    "来週のイベント限定ガチャ誰引く予定ですか？",
                    "2026-11-03T02:00:00Z",
                    "c2",
                ),
                mk_msg(
                    "i3",
                    "新キャラの性能紹介動画が公開されましたね！",
                    "2026-11-03T03:00:00Z",
                    "c2",
                ),
            ],
        ];

        let req = ScorePairItem {
            id: "del".into(),
            suspect_profile: Some(susp),
            candidate_profile: Some(cand),
            suspect_messages: msgs_a,
            candidate_messages: msgs_b,
            suspect_centroid: None,
            candidate_centroid: None,
            impostor_messages: Some(imp.clone()),
            ..Default::default()
        };
        let now = parse_ts_ms(Some("2026-12-01T12:00:00Z")).unwrap();
        let res = score_pair(&req, now);
        assert_eq!(res.metrics.cross_account_delete_reposts, 1);
        assert!(res.metrics.compression_similarity.is_some());
        assert!(res.metrics.impostors_score.is_some());
        assert!(res.score >= 85);

        // Verify deduplicated ref tables produce bit-for-bit identical output to inline items.
        let ca = vec![0.8, 0.6, 0.0];
        let cb = vec![0.78, 0.62, 0.05];
        let inline_item = ScorePairItem {
            suspect_centroid: Some(ca.clone()),
            candidate_centroid: Some(cb.clone()),
            ..req.clone()
        };
        let inline_resp = score_batch(&ScoreBatchRequest {
            now_ms: now,
            items: vec![inline_item],
            ..Default::default()
        });

        let mut message_lists = vec![req.suspect_messages.clone(), req.candidate_messages.clone()];
        let imp_start = message_lists.len();
        message_lists.extend(imp);
        let imp_refs: Vec<usize> = (imp_start..message_lists.len()).collect();

        let ref_resp = score_batch(&ScoreBatchRequest {
            now_ms: now,
            profiles: vec![
                req.suspect_profile.clone().unwrap(),
                req.candidate_profile.clone().unwrap(),
            ],
            message_lists,
            centroids: vec![ca, cb],
            items: vec![ScorePairItem {
                id: "del".into(),
                suspect_profile_ref: Some(0),
                candidate_profile_ref: Some(1),
                suspect_messages_ref: Some(0),
                candidate_messages_ref: Some(1),
                suspect_centroid_ref: Some(0),
                candidate_centroid_ref: Some(1),
                impostor_messages_refs: Some(imp_refs),
                ..Default::default()
            }],
        });

        assert_eq!(
            serde_json::to_value(&inline_resp.results).unwrap(),
            serde_json::to_value(&ref_resp.results).unwrap()
        );
    }
}
