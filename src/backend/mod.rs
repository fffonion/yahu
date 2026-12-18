use chrono::Datelike;
use std::{
    cmp::Reverse,
    collections::{BTreeMap, HashMap, HashSet},
    convert::Infallible,
    env,
    ffi::{OsStr, OsString},
    io::{Read, Write},
    net::IpAddr,
    path::{Component, Path, PathBuf},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{
        DefaultBodyLimit, Path as AxumPath, Query, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode, Uri, header},
    middleware::{self, Next},
    response::{
        Html, IntoResponse,
        sse::{Event as SseEvent, KeepAlive, Sse},
    },
    routing::{any, delete, get, patch, post},
};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use clap::Parser;
use filetime::FileTime;
use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, Mac};
use include_dir::{Dir, include_dir};
use notify::{
    EventKind, RecommendedWatcher, RecursiveMode, Watcher,
    event::{AccessKind, AccessMode, ModifyKind},
};
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;
use tokio::{
    fs,
    io::AsyncReadExt,
    net::TcpListener,
    process::Command,
    sync::{Mutex, RwLock, broadcast, mpsc, watch},
    time::{Instant, MissedTickBehavior, interval, sleep, sleep_until, timeout},
};
use tower_http::trace::TraceLayer;
use tracing::{info, warn};
use yet_another_hermes_ui::{
    ModelCache, fresh_model_cache_body, fresh_persisted_model_cache_body,
    model_cache_payload_from_source, persist_model_cache_body, stale_persisted_model_cache_body,
};

type HmacSha256 = Hmac<Sha256>;

static ASSETS: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/dist");
const SESSION_COOKIE: &str = "hermes_webui_session";
const MAX_PROXY_BODY: usize = 32 * 1024 * 1024;
const SESSION_TTL: u64 = 7 * 24 * 60 * 60;
const SESSION_REFRESH_AFTER: u64 = SESSION_TTL / 2;
const API_MESSAGE_WATCH_WINDOW: usize = 80;
const CHAT_WATCH_POLL_INTERVAL: Duration = Duration::from_secs(5);
const CHAT_STREAM_BROADCAST_CAPACITY: usize = 32;
const CHAT_STREAM_SNAPSHOT_IDLE_TTL: Duration = Duration::from_secs(10 * 60);
const IDLE_CACHE_SWEEP_INTERVAL: Duration = Duration::from_secs(60);
const WORKSPACE_BINARY_PREVIEW_LIMIT: usize = 1024 * 1024;

#[derive(Clone)]
struct ActiveChatStreamSnapshot {
    updated_at: Instant,
    messages: Vec<serde_json::Value>,
}

struct SharedSessionWatchFeed {
    updates: broadcast::Sender<Vec<serde_json::Value>>,
    worker_started: AtomicBool,
}

impl SharedSessionWatchFeed {
    fn new() -> Self {
        let (updates, _) = broadcast::channel(16);
        Self {
            updates,
            worker_started: AtomicBool::new(false),
        }
    }
}

fn path_segment(value: &str) -> String {
    utf8_percent_encode(value, NON_ALPHANUMERIC)
        .to_string()
        .replace("%2D", "-")
        .replace("%2E", ".")
        .replace("%5F", "_")
        .replace("%7E", "~")
}

fn websocket_origin_allowed(headers: &HeaderMap) -> bool {
    let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
    else {
        return true;
    };
    let Some(host) = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let Ok(origin_uri) = origin.parse::<Uri>() else {
        return false;
    };
    let Some(origin_authority) = origin_uri.authority() else {
        return false;
    };
    let Ok(host_authority) = host.parse::<axum::http::uri::Authority>() else {
        return false;
    };
    let default_port = match origin_uri.scheme_str() {
        Some("http") => 80,
        Some("https") => 443,
        _ => return false,
    };
    origin_authority
        .host()
        .eq_ignore_ascii_case(host_authority.host())
        && origin_authority.port_u16().unwrap_or(default_port)
            == host_authority.port_u16().unwrap_or(default_port)
}

#[derive(Parser, Debug)]
#[command(
    author,
    version,
    about = "Yet Another Hermes UI — single-binary web interface for Hermes Agent"
)]
struct Args {
    #[arg(long, env = "HERMES_WEBUI_HOST", default_value = "127.0.0.1")]
    host: IpAddr,

    #[arg(long, env = "HERMES_WEBUI_PORT", default_value_t = 9642)]
    port: u16,

    #[arg(long, env = "HERMES_API_URL", default_value = "http://127.0.0.1:8642")]
    api_url: String,

    #[arg(long, env = "HERMES_API_KEY")]
    api_key: Option<String>,

    #[arg(long, env = "HERMES_WEBUI_AUTH_KEY")]
    auth_key: Option<String>,

    #[arg(long, default_value_t = false)]
    insecure: bool,

    #[arg(long, env = "HERMES_WEBUI_WORKSPACE", default_value = ".")]
    workspace: PathBuf,

    #[arg(long, env = "HERMES_WEBUI_WORKSPACES", value_delimiter = ',')]
    workspaces: Vec<PathBuf>,

    #[arg(long, env = "HERMES_HOME")]
    hermes_home: Option<PathBuf>,

    #[arg(long, env = "HERMES_WEBUI_IMAGE_DIR")]
    image_dir: Option<PathBuf>,
}
#[derive(Clone)]
struct AppState {
    client: reqwest::Client,
    api_url: String,
    api_key: Option<String>,
    auth_key: Option<String>,
    insecure: bool,
    workspace_roots: Arc<Vec<WorkspaceRoot>>,
    hermes_home: PathBuf,
    ui_preferences_write: Arc<Mutex<()>>,
    image_dir: PathBuf,
    updates: broadcast::Sender<String>,
    deletes: broadcast::Sender<String>,
    chat_streams: broadcast::Sender<String>,
    kanban_events: broadcast::Sender<String>,
    session_watch_feeds: Arc<RwLock<HashMap<String, Arc<SharedSessionWatchFeed>>>>,
    active_chat_streams: Arc<RwLock<HashMap<String, ActiveChatStreamSnapshot>>>,
    active_chat_run_ids: Arc<RwLock<HashMap<String, String>>>,
    subagent_feeds: Arc<RwLock<HashMap<String, watch::Sender<String>>>>,
    subagent_todo_watchers: Arc<RwLock<HashMap<String, usize>>>,
    model_cache: Arc<RwLock<ModelCache>>,
    model_price_cache: Arc<RwLock<ModelPriceCache>>,
    insights_snapshot_refresh: Arc<Mutex<()>>,
    provider_usage_cache: Arc<ProviderUsageCache>,
}

#[derive(Deserialize)]
struct WorkspaceQuery {
    path: Option<String>,
    download: Option<String>,
    preview: Option<String>,
    base: Option<String>,
    skip: Option<usize>,
    full_context: Option<bool>,
}

#[derive(Deserialize)]
struct WorkspaceListQuery {
    path: Option<String>,
    git_status: Option<bool>,
}

#[derive(Serialize)]
struct WorkspaceList {
    root: String,
    path: String,
    entries: Vec<WorkspaceEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    roots: Option<Vec<WorkspaceRootInfo>>,
}

#[derive(Clone)]
struct WorkspaceRoot {
    name: String,
    path: PathBuf,
}

#[derive(Serialize)]
struct WorkspaceRootInfo {
    name: String,
    path: String,
    index: usize,
}

#[derive(Serialize)]
struct WorkspaceEntry {
    name: String,
    path: String,
    kind: String,
    size: Option<u64>,
    modified: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    git_changed: bool,
}

#[derive(Deserialize)]
struct WorkspaceRenamePayload {
    name: String,
}

#[derive(Deserialize)]
struct WorkspaceSavePayload {
    content: String,
}

#[derive(Deserialize)]
struct SkillQuery {
    name: Option<String>,
    path: Option<String>,
}

#[derive(Serialize, Clone)]
struct SkillInfo {
    name: String,
    description: String,
    version: String,
    category: String,
    enabled: bool,
}

#[derive(Deserialize)]
struct SkillTogglePayload {
    enabled: bool,
}

#[derive(Deserialize)]
struct SkillRecentPayload {
    name: String,
}

#[derive(Deserialize, Serialize)]
struct MemoryPayload {
    memory: String,
    user: String,
}

#[derive(Deserialize)]
struct ChatMessagesQuery {
    before: Option<i64>,
    after: Option<i64>,
    around: Option<i64>,
    limit: Option<usize>,
    view: Option<String>,
}

#[derive(Deserialize)]
struct SessionSearchQuery {
    q: Option<String>,
    limit: Option<usize>,
    hide_cron_cli: Option<bool>,
    pinned_ids: Option<String>,
}

pub async fn run() -> anyhow::Result<()> {
    let args = Args::parse();
    if !args.insecure && args.auth_key.as_deref().unwrap_or_default().is_empty() {
        anyhow::bail!(
            "set HERMES_WEBUI_AUTH_KEY / --auth-key, or pass --insecure for local-only testing"
        );
    }

    let declared: Vec<PathBuf> = if args.workspaces.is_empty() {
        vec![args.workspace.clone()]
    } else {
        args.workspaces.clone()
    };
    let mut workspace_roots: Vec<WorkspaceRoot> = Vec::new();
    for path in declared {
        let canonical = path.canonicalize().unwrap_or(path);
        if workspace_roots.iter().any(|root| root.path == canonical) {
            continue;
        }
        let name = canonical
            .file_name()
            .and_then(|value| value.to_str())
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| canonical.display().to_string());
        workspace_roots.push(WorkspaceRoot {
            name,
            path: canonical,
        });
    }
    let hermes_home = args.hermes_home.unwrap_or_else(|| {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".hermes")
    });
    fs::create_dir_all(&hermes_home).await?;
    migrate_yahu_json(&hermes_home)?;
    let image_dir = args
        .image_dir
        .unwrap_or_else(|| hermes_home.join("cache/images"));
    fs::create_dir_all(&image_dir).await?;
    let image_dir = image_dir.canonicalize().unwrap_or(image_dir);
    let (updates, _) = broadcast::channel::<String>(128);
    let (deletes, _) = broadcast::channel::<String>(128);
    let (chat_streams, _) = broadcast::channel::<String>(CHAT_STREAM_BROADCAST_CAPACITY);
    let (kanban_events, _) = broadcast::channel::<String>(128);
    let (fs_tx, fs_rx) = mpsc::unbounded_channel::<PathBuf>();
    let _image_watcher = start_image_watcher(&image_dir, fs_tx)?;
    tokio::spawn(process_fs_events(image_dir.clone(), fs_rx, updates.clone()));

    let state = Arc::new(AppState {
        client: reqwest::Client::new(),
        api_url: args.api_url.trim_end_matches('/').to_string(),
        api_key: args
            .api_key
            .or_else(|| std::env::var("API_SERVER_KEY").ok())
            .or_else(|| std::env::var("HERMES_API_KEY").ok()),
        auth_key: args.auth_key,
        insecure: args.insecure,
        workspace_roots: Arc::new(workspace_roots),
        hermes_home,
        ui_preferences_write: Arc::new(Mutex::new(())),
        image_dir,
        updates,
        deletes,
        chat_streams,
        kanban_events,
        session_watch_feeds: Arc::new(RwLock::new(HashMap::new())),
        active_chat_streams: Arc::new(RwLock::new(HashMap::new())),
        active_chat_run_ids: Arc::new(RwLock::new(HashMap::new())),
        subagent_feeds: Arc::new(RwLock::new(HashMap::new())),
        subagent_todo_watchers: Arc::new(RwLock::new(HashMap::new())),
        model_cache: Arc::new(RwLock::new(ModelCache::default())),
        model_price_cache: Arc::new(RwLock::new(ModelPriceCache::default())),
        insights_snapshot_refresh: Arc::new(Mutex::new(())),
        provider_usage_cache: Arc::new(ProviderUsageCache::default()),
    });
    tokio::spawn(run_idle_cache_cleanup(state.clone()));
    tokio::spawn(run_insights_snapshot_collector(state.clone()));
    tokio::spawn(run_vyceai_snapshot_collector(state.clone()));
    tokio::spawn(run_provider_daily_snapshot_collector(state.clone()));

    let mcp_listener =
        kanban_mcp_bind(KANBAN_MCP_ADDR.parse().expect("kanban MCP address")).await?;
    let mcp_state = state.clone();
    tokio::spawn(async move {
        if let Err(err) = axum::serve(mcp_listener, kanban_mcp_router(mcp_state)).await {
            eprintln!("kanban MCP server stopped: {err}");
        }
    });

    let app = app_router(state);
    let listener = TcpListener::bind((args.host, args.port)).await?;
    eprintln!(
        "Hermes Headless WebUI listening on http://{}:{}",
        args.host, args.port
    );
    axum::serve(listener, app).await?;
    Ok(())
}

fn app_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/runtime-config", get(runtime_config))
        .route(
            "/ui-preferences",
            get(get_ui_preferences).patch(patch_ui_preferences),
        )
        .route("/login", get(login_page).post(login_submit))
        .route("/logout", post(logout))
        .route("/workspace/list", get(workspace_list))
        .route("/workspace/repo", get(workspace_repo))
        .route("/workspace/file", get(workspace_file).put(workspace_save))
        .route("/workspace/diff", get(workspace_diff))
        .route("/workspace/commits", get(workspace_commits))
        .route(
            "/workspace/review",
            post(workspace_review_report)
                .layer(DefaultBodyLimit::max(WORKSPACE_REVIEW_JSON_BODY_LIMIT)),
        )
        // Keep route shape discoverable for regression tests: .route("/workspace/item", patch(workspace_rename).delete(workspace_delete))
        .route(
            "/workspace/item",
            patch(workspace_rename).delete(workspace_delete),
        )
        .route("/skills/list", get(skills_list))
        // Keep route shape discoverable for regression tests: .route("/skills/recent", get(skills_recent).post(skill_recent_record))
        .route(
            "/skills/recent",
            get(skills_recent).post(skill_recent_record),
        )
        .route("/skills/files", get(skill_files))
        .route("/skills/file", get(skill_file).put(skill_file_write))
        .route("/skills/download/{name}", get(skill_download))
        .route("/skills/toggle/{name}", post(skill_toggle))
        .route(
            "/skills/item",
            patch(skill_item_rename).delete(skill_item_delete),
        )
        .route("/skills/{name}", delete(skill_delete))
        .route("/skills/backups", get(skill_backups))
        .route("/skills/rollback/{id}", post(skill_rollback))
        .route("/memory", get(memory_get).put(memory_put))
        .route("/terminal/ws", get(web_terminal_websocket))
        .route("/models-cache", get(models_cached))
        .route("/sessions/search", get(sessions_search))
        .route("/sessions/{session_id}/canonical", get(session_canonical))
        .route(
            "/sessions/{session_id}/reasoning",
            get(session_reasoning_effort),
        )
        .route(
            "/sessions/{session_id}/title",
            patch(rename_session_lineage),
        )
        .route("/chat/messages/{session_id}", get(chat_messages_page))
        .route(
            "/chat/subagents/{session_id}/messages",
            get(subagent_messages),
        )
        .route(
            "/chat/subagents/{session_id}/snapshot",
            get(subagent_snapshot),
        )
        .route("/chat/user-nav/{session_id}", get(chat_user_nav))
        .route(
            "/chat/context-window/{session_id}",
            get(chat_context_window),
        )
        .route("/chat/attachments", post(chat_upload_attachments))
        .route("/chat/stream/{session_id}", post(chat_stream))
        .route("/chat/stream/{session_id}/stop", post(stop_chat_stream))
        .route("/chat/stream/{session_id}/status", get(chat_stream_status))
        .route("/chat/media", get(chat_media_file))
        .route("/version", get(yahu_version))
        .route("/update/check", get(check_update))
        .route("/update/apply", post(apply_update))
        .route("/insights/usage", get(insights_usage))
        .route("/provider-usage", get(provider_usage_handler))
        .route(
            "/provider-auth/opendesign/start",
            post(opendesign_auth_start),
        )
        .route(
            "/provider-auth/opendesign/status",
            get(opendesign_auth_status),
        )
        .route(
            "/provider-auth/opendesign/cancel",
            post(opendesign_auth_cancel),
        )
        .route("/provider-icons/agentrouter.png", get(agentrouter_logo))
        .route("/provider-icons/{provider}", get(provider_icon))
        .route("/chat/watch/{session_id}", get(chat_watch))
        .route("/chat/subagents/{session_id}/ws", get(subagent_websocket))
        .route("/image-api/images", get(list_images))
        .route("/image-api/images/refresh", get(refresh_images))
        .route("/image-api/stats", get(image_stats))
        .route("/image-api/events", get(image_events))
        .route("/image-files/{filename}", get(serve_png))
        .route("/image-download/{filename}", get(download_heic))
        .route("/image-api/images/{filename}/metadata", get(image_metadata))
        // Keep route shape discoverable for regression tests: .route("/image-api/images/{filename}", get(image_entry).delete(delete_image))
        .route(
            "/image-api/images/{filename}",
            get(image_entry).delete(delete_image),
        )
        .route("/image-api/images/{filename}/heic", post(generate_heic))
        .route("/image-api/batch-delete", post(batch_delete))
        .route("/image-api/batch-download", post(batch_download))
        .route("/image-api/batch-mtime", post(batch_mtime))
        .route("/kanban/events", get(kanban_events))
        .route(
            "/kanban/projects",
            get(list_kanban_projects).post(create_kanban_project),
        )
        .route(
            "/kanban/projects/{project_id}",
            get(get_kanban_project)
                .patch(rename_kanban_project)
                .delete(delete_kanban_project),
        )
        .route(
            "/kanban/projects/{project_id}/cards",
            post(create_kanban_card),
        )
        .route(
            "/kanban/projects/{project_id}/reorder",
            post(reorder_kanban_column),
        )
        .route(
            "/kanban/projects/{project_id}/history",
            get(list_kanban_history),
        )
        .route(
            "/kanban/delegations/{delegation_id}",
            get(resolve_kanban_delegation),
        )
        .route(
            "/kanban/cards/{card_id}",
            patch(patch_kanban_card).delete(delete_kanban_card),
        )
        .route("/hermes/{*path}", any(proxy_hermes))
        .fallback(static_assets)
        .layer(middleware::from_fn_with_state(state.clone(), require_auth))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

mod newapi;
include!("auth.rs");
include!("yahu_storage.rs");
include!("ui_preferences.rs");
include!("assets.rs");
include!("proxy.rs");
include!("models.rs");
include!("sessions.rs");
include!("insights.rs");
include!("provider_usage.rs");
include!("workspace.rs");
include!("skills.rs");
include!("memory.rs");
include!("chat_uploads.rs");
include!("chat_media.rs");
include!("terminal.rs");
include!("subagents.rs");
include!("update.rs");
include!("images.rs");
include!("kanban.rs");
include!("kanban_mcp.rs");
include!("tests.rs");
