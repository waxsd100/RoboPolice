use chrono::Utc;
use robopolice_worker::{
    avatar::{AvatarEngine, AvatarSimilarityRequest},
    image_ops::{process_image, EmojiCombineRequest, EmojiCombiner, ImageProcessRequest},
    scoring::{score_batch, ScoreBatchRequest},
    text_parse::{parse_text, TextParseRequest},
};
use serde_json::json;
use std::env;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use tracing::{error, info, warn};
use zenoh::bytes::{Encoding, ZBytes};

const MAX_SCORE_PAYLOAD_BYTES: usize = 8 * 1024 * 1024;
const MAX_AVATAR_PAYLOAD_BYTES: usize = 512 * 1024;
const MAX_IMAGE_PAYLOAD_BYTES: usize = 20 * 1024 * 1024;
const MAX_EMOJI_PAYLOAD_BYTES: usize = 4 * 1024 * 1024;
const MAX_TEXT_PAYLOAD_BYTES: usize = 8 * 1024 * 1024;

const MAX_CONCURRENT_SCORE_QUERIES: usize = 4;
const MAX_CONCURRENT_AVATAR_QUERIES: usize = 4;
const MAX_CONCURRENT_IMAGE_QUERIES: usize = 2;
const MAX_CONCURRENT_EMOJI_QUERIES: usize = 2;
const MAX_CONCURRENT_TEXT_QUERIES: usize = 8;

fn extract_bounded_payload(payload: Option<&ZBytes>, max_bytes: usize) -> Result<Vec<u8>, usize> {
    let Some(p) = payload else {
        return Ok(Vec::new());
    };
    let len = p.len();
    if len > max_bytes {
        return Err(len);
    }
    Ok(p.to_bytes().into_owned())
}

fn build_zenoh_config(
    endpoints: &[String],
) -> Result<zenoh::Config, Box<dyn std::error::Error + Send + Sync>> {
    let user = env::var("ZENOH_USER")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let password = env::var("ZENOH_PASSWORD").ok().filter(|s| !s.is_empty());

    let transport = match (user, password) {
        (Some(u), Some(p)) => json!({
            "shared_memory": { "enabled": false },
            "auth": {
                "usrpwd": {
                    "user": u,
                    "password": p
                }
            }
        }),
        _ => json!({
            "shared_memory": { "enabled": false }
        }),
    };

    let cfg = json!({
        "mode": "client",
        "connect": {
            "endpoints": endpoints
        },
        "scouting": {
            "multicast": { "enabled": false },
            "gossip": { "enabled": false }
        },
        "transport": transport
    });
    let config = zenoh::Config::from_json5(&cfg.to_string())?;
    Ok(config)
}

async fn run_health_server(bind_addr: String, ready: Arc<AtomicBool>) {
    let listener = match TcpListener::bind(&bind_addr).await {
        Ok(l) => l,
        Err(e) => {
            error!("Failed to bind health endpoint {bind_addr}: {e}");
            return;
        }
    };
    info!("Health endpoint listening on http://{bind_addr}/healthz");
    loop {
        let Ok((mut stream, _)) = listener.accept().await else {
            continue;
        };
        let is_ready = ready.load(Ordering::Relaxed);
        tokio::spawn(async move {
            let mut buf = [0u8; 512];
            let _ = tokio::time::timeout(Duration::from_millis(500), stream.read(&mut buf)).await;
            let body = json!({
                "ok": is_ready,
                "zenohConnected": is_ready,
                "version": env!("CARGO_PKG_VERSION"),
            })
            .to_string();
            let status_line = if is_ready {
                "HTTP/1.1 200 OK"
            } else {
                "HTTP/1.1 503 Service Unavailable"
            };
            let resp = format!(
                "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
        });
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("install SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = sigterm.recv() => {},
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    tracing_subscriber::fmt()
        .with_env_filter(env::var("RUST_LOG").unwrap_or_else(|_| "info,zenoh=warn".to_string()))
        .init();

    if let Ok(raw_threads) = env::var("WORKER_THREADS") {
        if let Ok(n) = raw_threads.parse::<usize>() {
            if n > 0 {
                let _ = rayon::ThreadPoolBuilder::new()
                    .num_threads(n)
                    .build_global();
            }
        }
    }

    let endpoints: Vec<String> = env::var("ZENOH_CONNECT")
        .unwrap_or_else(|_| "tcp/127.0.0.1:7447".to_string())
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    let health_bind = env::var("HEALTH_BIND").unwrap_or_else(|_| "0.0.0.0:8081".to_string());

    let ready = Arc::new(AtomicBool::new(false));
    tokio::spawn(run_health_server(health_bind, Arc::clone(&ready)));

    let config = build_zenoh_config(&endpoints)?;
    info!("Connecting to Zenoh endpoints {:?}...", endpoints);
    let session = zenoh::open(config).await?;
    ready.store(true, Ordering::Relaxed);
    info!("Zenoh session open");

    let avatar_engine = Arc::new(AvatarEngine::new()?);
    let emoji_combiner = Arc::new(EmojiCombiner::new()?);

    let score_queryable = session
        .declare_queryable("robopolice/worker/alt/score-batch")
        .await?;
    let avatar_queryable = session
        .declare_queryable("robopolice/worker/avatar/similarity")
        .await?;
    let image_queryable = session
        .declare_queryable("robopolice/worker/image/process")
        .await?;
    let emoji_queryable = session
        .declare_queryable("robopolice/worker/image/emoji-combine")
        .await?;
    let text_queryable = session
        .declare_queryable("robopolice/worker/text/parse")
        .await?;

    let score_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_SCORE_QUERIES));
    let avatar_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_AVATAR_QUERIES));
    let image_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_IMAGE_QUERIES));
    let emoji_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_EMOJI_QUERIES));
    let text_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_TEXT_QUERIES));

    let score_task = tokio::spawn(async move {
        while let Ok(query) = score_queryable.recv_async().await {
            let sem = Arc::clone(&score_sem);
            tokio::spawn(async move {
                let Ok(_permit) = sem.acquire().await else {
                    return;
                };
                let reply_bytes =
                    match extract_bounded_payload(query.payload(), MAX_SCORE_PAYLOAD_BYTES) {
                        Ok(raw) => match serde_json::from_slice::<ScoreBatchRequest>(&raw) {
                            Ok(req) => {
                                match tokio::task::spawn_blocking(move || score_batch(&req)).await {
                                    Ok(res) => {
                                        serde_json::to_vec(&res).unwrap_or_else(|_| b"{}".to_vec())
                                    }
                                    Err(e) => {
                                        warn!("score_batch join error: {e}");
                                        br#"{"error":"worker task failed"}"#.to_vec()
                                    }
                                }
                            }
                            Err(e) => {
                                warn!("invalid score-batch payload: {e}");
                                br#"{"error":"invalid request"}"#.to_vec()
                            }
                        },
                        Err(len) => {
                            warn!("oversized score-batch payload ({len} bytes)");
                            br#"{"error":"payload too large","errorCode":"payload_too_large"}"#
                                .to_vec()
                        }
                    };
                if let Err(e) = query
                    .reply(query.key_expr().clone(), reply_bytes)
                    .encoding(Encoding::APPLICATION_JSON)
                    .await
                {
                    warn!("failed sending score-batch reply: {e}");
                }
            });
        }
    });

    let avatar_task = tokio::spawn(async move {
        while let Ok(query) = avatar_queryable.recv_async().await {
            let engine = Arc::clone(&avatar_engine);
            let sem = Arc::clone(&avatar_sem);
            tokio::spawn(async move {
                let Ok(_permit) = sem.acquire().await else {
                    return;
                };
                let reply_bytes =
                    match extract_bounded_payload(query.payload(), MAX_AVATAR_PAYLOAD_BYTES) {
                        Ok(raw) => match serde_json::from_slice::<AvatarSimilarityRequest>(&raw) {
                            Ok(req) => {
                                let res = engine.evaluate_avatar_similarity(&req).await;
                                serde_json::to_vec(&res).unwrap_or_else(|_| b"{}".to_vec())
                            }
                            Err(e) => {
                                warn!("invalid avatar/similarity payload: {e}");
                                br#"{"error":"invalid request"}"#.to_vec()
                            }
                        },
                        Err(len) => {
                            warn!("oversized avatar/similarity payload ({len} bytes)");
                            br#"{"error":"payload too large","errorCode":"payload_too_large"}"#
                                .to_vec()
                        }
                    };
                if let Err(e) = query
                    .reply(query.key_expr().clone(), reply_bytes)
                    .encoding(Encoding::APPLICATION_JSON)
                    .await
                {
                    warn!("failed sending avatar/similarity reply: {e}");
                }
            });
        }
    });

    let image_task = tokio::spawn(async move {
        while let Ok(query) = image_queryable.recv_async().await {
            let sem = Arc::clone(&image_sem);
            tokio::spawn(async move {
                let Ok(_permit) = sem.acquire().await else {
                    return;
                };
                let reply_bytes =
                    match extract_bounded_payload(query.payload(), MAX_IMAGE_PAYLOAD_BYTES) {
                        Ok(raw) => match serde_json::from_slice::<ImageProcessRequest>(&raw) {
                            Ok(req) => {
                                match tokio::task::spawn_blocking(move || process_image(&req)).await
                                {
                                    Ok(res) => {
                                        serde_json::to_vec(&res).unwrap_or_else(|_| b"{}".to_vec())
                                    }
                                    Err(e) => {
                                        warn!("image/process join error: {e}");
                                        br#"{"error":"worker task failed"}"#.to_vec()
                                    }
                                }
                            }
                            Err(e) => {
                                warn!("invalid image/process payload: {e}");
                                br#"{"error":"invalid request","errorCode":"invalid_request"}"#
                                    .to_vec()
                            }
                        },
                        Err(len) => {
                            warn!("oversized image/process payload ({len} bytes)");
                            br#"{"error":"payload too large","errorCode":"payload_too_large"}"#
                                .to_vec()
                        }
                    };
                if let Err(e) = query
                    .reply(query.key_expr().clone(), reply_bytes)
                    .encoding(Encoding::APPLICATION_JSON)
                    .await
                {
                    warn!("failed sending image/process reply: {e}");
                }
            });
        }
    });

    let emoji_task = tokio::spawn(async move {
        while let Ok(query) = emoji_queryable.recv_async().await {
            let combiner = Arc::clone(&emoji_combiner);
            let sem = Arc::clone(&emoji_sem);
            tokio::spawn(async move {
                let Ok(_permit) = sem.acquire().await else {
                    return;
                };
                let reply_bytes =
                    match extract_bounded_payload(query.payload(), MAX_EMOJI_PAYLOAD_BYTES) {
                        Ok(raw) => match serde_json::from_slice::<EmojiCombineRequest>(&raw) {
                            Ok(req) => {
                                let res = combiner.combine_emojis(&req).await;
                                serde_json::to_vec(&res).unwrap_or_else(|_| b"{}".to_vec())
                            }
                            Err(e) => {
                                warn!("invalid image/emoji-combine payload: {e}");
                                br#"{"error":"invalid request"}"#.to_vec()
                            }
                        },
                        Err(len) => {
                            warn!("oversized image/emoji-combine payload ({len} bytes)");
                            br#"{"error":"payload too large","errorCode":"payload_too_large"}"#
                                .to_vec()
                        }
                    };
                if let Err(e) = query
                    .reply(query.key_expr().clone(), reply_bytes)
                    .encoding(Encoding::APPLICATION_JSON)
                    .await
                {
                    warn!("failed sending image/emoji-combine reply: {e}");
                }
            });
        }
    });

    let text_task = tokio::spawn(async move {
        while let Ok(query) = text_queryable.recv_async().await {
            let sem = Arc::clone(&text_sem);
            tokio::spawn(async move {
                let Ok(_permit) = sem.acquire().await else {
                    return;
                };
                let reply_bytes =
                    match extract_bounded_payload(query.payload(), MAX_TEXT_PAYLOAD_BYTES) {
                        Ok(raw) => match serde_json::from_slice::<TextParseRequest>(&raw) {
                            Ok(req) => {
                                match tokio::task::spawn_blocking(move || parse_text(&req)).await {
                                    Ok(res) => {
                                        serde_json::to_vec(&res).unwrap_or_else(|_| b"{}".to_vec())
                                    }
                                    Err(e) => {
                                        warn!("text/parse join error: {e}");
                                        br#"{"error":"worker task failed"}"#.to_vec()
                                    }
                                }
                            }
                            Err(e) => {
                                warn!("invalid text/parse payload: {e}");
                                br#"{"error":"invalid request"}"#.to_vec()
                            }
                        },
                        Err(len) => {
                            warn!("oversized text/parse payload ({len} bytes)");
                            br#"{"error":"payload too large","errorCode":"payload_too_large"}"#
                                .to_vec()
                        }
                    };
                if let Err(e) = query
                    .reply(query.key_expr().clone(), reply_bytes)
                    .encoding(Encoding::APPLICATION_JSON)
                    .await
                {
                    warn!("failed sending text/parse reply: {e}");
                }
            });
        }
    });

    let status_session = session.clone();
    let status_task = tokio::spawn(async move {
        let threads = rayon::current_num_threads();
        let mut interval = tokio::time::interval(Duration::from_secs(15));
        loop {
            interval.tick().await;
            let payload = json!({
                "online": true,
                "version": env!("CARGO_PKG_VERSION"),
                "threads": threads,
                "ts": Utc::now().to_rfc3339(),
            })
            .to_string();
            if let Err(e) = status_session
                .put("robopolice/status/worker", payload)
                .encoding(Encoding::APPLICATION_JSON)
                .await
            {
                warn!("failed publishing worker status heartbeat: {e}");
            }
        }
    });

    shutdown_signal().await;
    info!("Shutting down robopolice-worker...");
    ready.store(false, Ordering::Relaxed);
    status_task.abort();
    score_task.abort();
    avatar_task.abort();
    image_task.abort();
    emoji_task.abort();
    text_task.abort();

    let offline_payload = json!({
        "online": false,
        "version": env!("CARGO_PKG_VERSION"),
        "threads": rayon::current_num_threads(),
        "ts": Utc::now().to_rfc3339(),
    })
    .to_string();
    let _ = session
        .put("robopolice/status/worker", offline_payload)
        .encoding(Encoding::APPLICATION_JSON)
        .await;
    let _ = session.close().await;
    Ok(())
}
