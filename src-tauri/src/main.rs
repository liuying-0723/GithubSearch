#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, State, WindowEvent};

#[cfg(windows)]
mod dpapi {
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb: u32,
        pb: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(data_in: *const DataBlob, desc: *const u16, entropy: *const DataBlob, reserved: *mut core::ffi::c_void, prompt: *mut core::ffi::c_void, flags: u32, data_out: *mut DataBlob) -> i32;
        fn CryptUnprotectData(data_in: *const DataBlob, desc: *mut *mut u16, entropy: *const DataBlob, reserved: *mut core::ffi::c_void, prompt: *mut core::ffi::c_void, flags: u32, data_out: *mut DataBlob) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(h: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
    }

    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = DataBlob { cb: data.len() as u32, pb: data.as_ptr() as *mut u8 };
        let mut out = DataBlob { cb: 0, pb: ptr::null_mut() };
        let ok = unsafe { CryptProtectData(&input, ptr::null(), ptr::null(), ptr::null_mut(), ptr::null_mut(), 0x1, &mut out) };
        if ok == 0 { return Err("DPAPI encrypt failed".to_string()); }
        let bytes = unsafe { std::slice::from_raw_parts(out.pb, out.cb as usize) }.to_vec();
        unsafe { LocalFree(out.pb as *mut core::ffi::c_void); }
        Ok(bytes)
    }

    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = DataBlob { cb: data.len() as u32, pb: data.as_ptr() as *mut u8 };
        let mut out = DataBlob { cb: 0, pb: ptr::null_mut() };
        let ok = unsafe { CryptUnprotectData(&input, ptr::null_mut(), ptr::null(), ptr::null_mut(), ptr::null_mut(), 0x1, &mut out) };
        if ok == 0 { return Err("DPAPI decrypt failed".to_string()); }
        let bytes = unsafe { std::slice::from_raw_parts(out.pb, out.cb as usize) }.to_vec();
        unsafe { LocalFree(out.pb as *mut core::ffi::c_void); }
        Ok(bytes)
    }
}

#[cfg(not(windows))]
mod dpapi {
    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> { Ok(data.to_vec()) }
    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> { Ok(data.to_vec()) }
}

const UA: &str = "GithubSearch/1.0 (+https://github.com)";
const API: &str = "https://api.github.com";
const ACCEPT_JSON: &str = "application/vnd.github+json";
const ACCEPT_RAW: &str = "application/vnd.github.raw";

// ---------------------------------------------------------------------------
// 路径与设置
// ---------------------------------------------------------------------------

fn data_dir() -> PathBuf {
    let base = dirs::data_local_dir().unwrap_or_else(|| PathBuf::from("."));
    let d = base.join("GithubSearch").join("app");
    let _ = fs::create_dir_all(&d);
    d
}

fn settings_path() -> PathBuf {
    data_dir().join("tauri_settings.json")
}

fn token_history_path() -> PathBuf {
    data_dir().join("token_history.dat")
}

fn token_history_bak_path() -> PathBuf {
    data_dir().join("token_history.bak")
}

fn token_history_legacy_path() -> PathBuf {
    data_dir().join("token_history.json")
}

fn default_download_dir() -> String {
    if let Some(p) = dirs::download_dir() {
        return p.to_string_lossy().to_string();
    }
    if let Some(h) = dirs::home_dir() {
        return h.join("Downloads").to_string_lossy().to_string();
    }
    data_dir().to_string_lossy().to_string()
}

#[derive(Serialize, Deserialize, Clone)]
struct Settings {
    #[serde(default)]
    download_dir: String,
    #[serde(default)]
    download_dir_initialized: bool,
    #[serde(default)]
    speed_kb: u64,
    #[serde(default)]
    close_to_tray: bool,
    #[serde(default)]
    token: String,
    #[serde(default)]
    language: String,
    #[serde(default)]
    search_fields: String,
    #[serde(default)]
    search_priority: String,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            download_dir: default_download_dir(),
            download_dir_initialized: false,
            speed_kb: 0,
            close_to_tray: true,
            token: String::new(),
            language: "zh-CN".to_string(),
            search_fields: "name,description,readme".to_string(),
            search_priority: "name,description,readme".to_string(),
        }
    }
}

fn load_settings() -> Settings {
    let mut s = match fs::read_to_string(settings_path()) {
        Ok(text) => serde_json::from_str::<Settings>(&text).unwrap_or_default(),
        Err(_) => Settings::default(),
    };
    if !s.download_dir_initialized || s.download_dir.trim().is_empty() {
        s.download_dir = default_download_dir();
    }
    if s.language.trim().is_empty() {
        s.language = "zh-CN".to_string();
    }
    if s.search_fields.trim().is_empty() {
        s.search_fields = "name,description,readme".to_string();
    }
    if s.search_priority.trim().is_empty() {
        s.search_priority = "name,description,readme".to_string();
    }
    s
}

fn persist_settings(s: &Settings) -> Result<(), String> {
    let text = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    fs::write(settings_path(), text).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// 历史令牌
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone)]
struct TokenRec {
    token: String,
    at: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn read_token_history() -> Vec<TokenRec> {
    for path in [token_history_path(), token_history_bak_path()] {
        if let Ok(bytes) = fs::read(&path) {
            if let Ok(plain) = dpapi::unprotect(&bytes) {
                if let Ok(list) = serde_json::from_slice::<Vec<TokenRec>>(&plain) {
                    return list;
                }
            }
        }
    }
    if let Some(list) = migrate_legacy_tokens() {
        write_token_history(&list);
        return list;
    }
    Vec::new()
}

fn migrate_legacy_tokens() -> Option<Vec<TokenRec>> {
    for path in [data_dir().join("token.json"), token_history_legacy_path()] {
        if let Ok(text) = fs::read_to_string(&path) {
            if let Some(list) = parse_token_list(&text) {
                let _ = fs::remove_file(&path);
                return Some(list);
            }
        }
    }
    None
}

fn parse_token_list(text: &str) -> Option<Vec<TokenRec>> {
    let value: Value = serde_json::from_str(text).ok()?;
    let arr = if value.is_array() {
        value.as_array().cloned().unwrap_or_default()
    } else {
        value.get("tokens").or_else(|| value.get("history")).or_else(|| value.get("items")).and_then(|v| v.as_array()).cloned().unwrap_or_default()
    };
    let mut out = Vec::new();
    for item in arr {
        if let Some(tok) = item.as_str() {
            out.push(TokenRec { token: tok.to_string(), at: now_ms() });
        } else if let Some(tok) = item.get("token").and_then(|v| v.as_str()) {
            let at = item.get("at").and_then(|v| v.as_u64()).unwrap_or_else(now_ms);
            out.push(TokenRec { token: tok.to_string(), at });
        }
    }
    if out.is_empty() { None } else { Some(out) }
}

fn write_token_history(list: &[TokenRec]) {
    let path = token_history_path();
    if path.exists() {
        let _ = fs::copy(&path, token_history_bak_path());
    }
    if let Ok(json) = serde_json::to_vec(list) {
        if let Ok(enc) = dpapi::protect(&json) {
            let _ = fs::write(&path, enc);
        }
    }
}

fn push_token(token: &str) {
    let token = token.trim();
    if token.is_empty() {
        return;
    }
    let mut list = read_token_history();
    if list.iter().any(|r| r.token == token) {
        return;
    }
    list.insert(0, TokenRec { token: token.to_string(), at: now_ms() });
    list.truncate(200);
    write_token_history(&list);
}

// ---------------------------------------------------------------------------
// HTTP 辅助
// ---------------------------------------------------------------------------

fn client() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .user_agent(UA)
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap_or_else(|_| reqwest::blocking::Client::new())
}

fn gh_get(url: &str, token: &str, accept: &str) -> Result<(u16, String), String> {
    let mut rb = client().get(url).header("Accept", accept);
    if !token.trim().is_empty() {
        rb = rb.header("Authorization", format!("Bearer {}", token.trim()));
    }
    let resp = rb.send().map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let body = resp.text().map_err(|e| e.to_string())?;
    Ok((status, body))
}

fn gh_json(url: &str, token: &str) -> Result<(u16, Value), String> {
    let (status, body) = gh_get(url, token, ACCEPT_JSON)?;
    let value = serde_json::from_str::<Value>(&body).unwrap_or(Value::Null);
    Ok((status, value))
}

fn gh_error_message(value: &Value, status: u16) -> String {
    if let Some(msg) = value.get("message").and_then(|m| m.as_str()) {
        if !msg.is_empty() {
            return format!("{}（HTTP {}）", msg, status);
        }
    }
    format!("HTTP {}", status)
}

// ---------------------------------------------------------------------------
// 平台识别与格式化
// ---------------------------------------------------------------------------

fn fmt_size(bytes: u64) -> String {
    let b = bytes as f64;
    if bytes >= 1 << 30 {
        format!("{:.1} GB", b / (1u64 << 30) as f64)
    } else if bytes >= 1 << 20 {
        format!("{:.1} MB", b / (1u64 << 20) as f64)
    } else if bytes >= 1 << 10 {
        format!("{:.1} KB", b / (1u64 << 10) as f64)
    } else {
        format!("{} B", bytes)
    }
}

fn fmt_speed(bps: f64) -> String {
    if bps <= 0.0 {
        return "—".to_string();
    }
    if bps >= (1u64 << 20) as f64 {
        format!("{:.1} MB/s", bps / (1u64 << 20) as f64)
    } else if bps >= (1u64 << 10) as f64 {
        format!("{:.1} KB/s", bps / (1u64 << 10) as f64)
    } else {
        format!("{:.0} B/s", bps)
    }
}

fn platform_of(name: &str) -> &'static str {
    let n = name.to_lowercase();
    for suffix in [".tar.gz", ".tar.xz", ".tar.bz2", ".tar.zst", ".tgz", ".txz", ".tbz2", ".tar"] {
        if n.ends_with(suffix) {
            return "Linux";
        }
    }
    let ext = n.rsplit('.').next().unwrap_or("");
    match ext {
        "exe" | "msi" | "msix" | "appx" => "Win",
        "dmg" | "pkg" => "mac",
        "appimage" | "deb" | "rpm" | "snap" | "flatpak" => "Linux",
        "apk" => "Android",
        "hap" => "Harmony",
        _ => "其他",
    }
}

fn short_date(s: &str) -> String {
    if s.len() >= 10 {
        s[..10].to_string()
    } else {
        s.to_string()
    }
}

fn dur_str(d: Duration) -> String {
    let s = d.as_secs();
    format!(
        "{}d {:02}:{:02}:{:02}",
        s / 86400,
        (s % 86400) / 3600,
        (s % 3600) / 60,
        s % 60
    )
}

// ---------------------------------------------------------------------------
// 仓库 / Release 视图
// ---------------------------------------------------------------------------

fn map_assets(release: &Value) -> Vec<Value> {
    release
        .get("assets")
        .and_then(|a| a.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|a| {
            let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let size = a.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
            json!({
                "platform": platform_of(&name),
                "name": name,
                "size_text": fmt_size(size),
                "downloads": a.get("download_count").and_then(|v| v.as_i64()).unwrap_or(0),
                "url": a.get("browser_download_url").and_then(|v| v.as_str()).unwrap_or(""),
                "digest": a.get("digest").and_then(|v| v.as_str()).unwrap_or(""),
                "state": ""
            })
        })
        .collect()
}

fn installable_count(assets: &[Value]) -> usize {
    assets
        .iter()
        .filter(|a| {
            matches!(
                a.get("platform").and_then(|p| p.as_str()),
                Some("Win") | Some("mac") | Some("Linux") | Some("Android") | Some("Harmony")
            )
        })
        .count()
}

/// 查询仓库最新 Release，返回 (tag, status, assets)。
fn fetch_release(full_name: &str, token: &str) -> (String, String, Vec<Value>) {
    let url = format!("{}/repos/{}/releases?per_page=1", API, full_name);
    match gh_json(&url, token) {
        Ok((status, value)) if status == 200 => {
            let arr = value.as_array().cloned().unwrap_or_default();
            if let Some(release) = arr.first() {
                let tag = release
                    .get("tag_name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let assets = map_assets(release);
                let n = installable_count(&assets);
                let status_text = if n > 0 {
                    format!("有安装包 {}", n)
                } else {
                    "无安装包".to_string()
                };
                (tag, status_text, assets)
            } else {
                ("无 Release".to_string(), "无 Release".to_string(), Vec::new())
            }
        }
        _ => ("查询失败".to_string(), "无安装包".to_string(), Vec::new()),
    }
}

fn repo_view(full: &Value, token: &str) -> Value {
    let full_name = full.get("full_name").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let license = full
        .get("license")
        .and_then(|l| l.get("spdx_id"))
        .and_then(|v| v.as_str())
        .filter(|s| *s != "NOASSERTION")
        .unwrap_or("—")
        .to_string();

    let (tag, status, assets) = fetch_release(&full_name, token);
    let asset_count = assets.len();
    let win_count = assets
        .iter()
        .filter(|a| a.get("platform").and_then(|p| p.as_str()) == Some("Win"))
        .count();
    let stars = full.get("stargazers_count").and_then(|v| v.as_i64()).unwrap_or(0);

    json!({
        "full_name": full_name,
        "stars": stars,
        "description": full.get("description").and_then(|v| v.as_str()).unwrap_or(""),
        "html_url": full.get("html_url").and_then(|v| v.as_str()).unwrap_or(""),
        "language": full.get("language").and_then(|v| v.as_str()).unwrap_or("—"),
        "license": license,
        "pushed_at": short_date(full.get("pushed_at").and_then(|v| v.as_str()).unwrap_or("")),
        "tag": tag,
        "status": status,
        "assets": assets,
        "asset_count": asset_count,
        "win_count": win_count
    })
}

fn repo_full_name_from_url(url: &str) -> Option<String> {
    let trimmed = url.trim().trim_end_matches('/');
    let rest = trimmed
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_start_matches("www.")
        .trim_start_matches("github.com")
        .trim_start_matches('/');
    let parts: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() >= 2 {
        Some(format!("{}/{}", parts[0], parts[1]))
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// 命令：设置
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_settings() -> Settings {
    let mut s = load_settings();
    if s.token.trim().is_empty() {
        if let Some(latest) = read_token_history().into_iter().max_by_key(|r| r.at) {
            if !latest.token.trim().is_empty() {
                s.token = latest.token;
                let _ = persist_settings(&s);
            }
        }
    }
    s
}

#[tauri::command]
fn save_settings(settings: Settings) -> Result<Settings, String> {
    let mut s = settings;
    if s.download_dir.trim().is_empty() {
        s.download_dir = default_download_dir();
    } else {
        s.download_dir_initialized = true;
    }
    persist_settings(&s)?;
    push_token(&s.token);
    Ok(s)
}

#[tauri::command]
fn get_default_download_dir() -> String {
    default_download_dir()
}

#[tauri::command]
fn path_exists(path: String) -> bool {
    PathBuf::from(&path).exists()
}

#[tauri::command]
fn pick_folder() -> Option<String> {
    rfd::FileDialog::new()
        .pick_folder()
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn get_token_history() -> Vec<TokenRec> {
    read_token_history()
}

#[tauri::command]
fn merge_token_history(tokens: Vec<String>) -> Vec<TokenRec> {
    let mut list = read_token_history();
    for tok in tokens {
        let tok = tok.trim().to_string();
        if tok.is_empty() || list.iter().any(|r| r.token == tok) {
            continue;
        }
        list.insert(0, TokenRec { token: tok, at: now_ms() });
    }
    list.truncate(200);
    write_token_history(&list);
    list
}

#[tauri::command]
fn clear_token_history() {
    let _ = fs::remove_file(token_history_path());
    let _ = fs::remove_file(token_history_bak_path());
}

// ---------------------------------------------------------------------------
// 命令：打开链接 / 定位文件
// ---------------------------------------------------------------------------

fn spawn_start(target: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", target])
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    spawn_start(&url)
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    spawn_start(&url)
}

#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(format!("/select,\"{}\"", path))
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        spawn_start(&path)
    }
}

// ---------------------------------------------------------------------------
// 命令：额度 / 搜索 / 详情（网络，异步 + 阻塞线程）
// ---------------------------------------------------------------------------

async fn run_blocking<F, T>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_rate_limit(token: String) -> Result<Value, String> {
    run_blocking(move || {
        let (status, value) = gh_json(&format!("{}/rate_limit", API), &token)?;
        if status != 200 {
            return Err(gh_error_message(&value, status));
        }
        let res = value.get("resources").cloned().unwrap_or(Value::Null);
        let search = res.get("search").cloned().unwrap_or(Value::Null);
        let core = res.get("core").cloned().unwrap_or(Value::Null);
        Ok(json!({
            "search_limit": search.get("limit").and_then(|v| v.as_u64()).unwrap_or(0),
            "search_remaining": search.get("remaining").and_then(|v| v.as_u64()).unwrap_or(0),
            "search_reset": search.get("reset").and_then(|v| v.as_u64()).unwrap_or(0),
            "core_limit": core.get("limit").and_then(|v| v.as_u64()).unwrap_or(0),
            "core_remaining": core.get("remaining").and_then(|v| v.as_u64()).unwrap_or(0),
            "core_reset": core.get("reset").and_then(|v| v.as_u64()).unwrap_or(0)
        }))
    })
    .await
}

#[tauri::command]
async fn search_repos(
    query: String,
    limit: u32,
    token: String,
    search_fields: String,
    search_priority: String,
) -> Result<Value, String> {
    run_blocking(move || {
        let _ = (&search_fields, &search_priority); // 由 GitHub 搜索语法处理，此处仅接收
        let q = urlencoding::encode(query.trim());
        let per_page = limit.clamp(1, 99);
        let url = format!(
            "{}/search/repositories?q={}&per_page={}&sort=stars&order=desc",
            API, q, per_page
        );
        let (status, value) = gh_json(&url, &token)?;
        if status != 200 {
            return Err(gh_error_message(&value, status));
        }
        let items = value
            .get("items")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mut out = Vec::with_capacity(items.len());
        for it in items.iter() {
            out.push(repo_view(it, &token));
        }
        Ok(json!({ "items": out }))
    })
    .await
}

#[tauri::command]
async fn get_repo_by_url(url: String, token: String) -> Result<Value, String> {
    run_blocking(move || {
        let full_name =
            repo_full_name_from_url(&url).ok_or_else(|| "无效的仓库链接".to_string())?;
        let (status, value) = gh_json(&format!("{}/repos/{}", API, full_name), &token)?;
        if status == 404 {
            return Err("仓库不存在".to_string());
        }
        if status != 200 {
            return Err(gh_error_message(&value, status));
        }
        Ok(repo_view(&value, &token))
    })
    .await
}

#[tauri::command]
async fn get_readme(full_name: String, token: String) -> Result<String, String> {
    run_blocking(move || {
        let url = format!("{}/repos/{}/readme", API, full_name);
        let (status, body) = gh_get(&url, &token, ACCEPT_RAW)?;
        if status == 200 {
            Ok(body)
        } else if status == 404 {
            Ok(String::new())
        } else {
            Err(format!("读取 README 失败（HTTP {}）", status))
        }
    })
    .await
}

#[tauri::command]
async fn get_repo_readme_file(
    full_name: String,
    path: String,
    token: String,
) -> Result<String, String> {
    run_blocking(move || {
        let encoded = path
            .split('/')
            .map(|seg| urlencoding::encode(seg).to_string())
            .collect::<Vec<_>>()
            .join("/");
        let url = format!("{}/repos/{}/contents/{}", API, full_name, encoded);
        let (status, body) = gh_get(&url, &token, ACCEPT_RAW)?;
        if status == 200 {
            Ok(body)
        } else {
            Err(format!("读取文件失败（HTTP {}）", status))
        }
    })
    .await
}

fn fetch_tree(full_name: &str, token: &str) -> Result<Vec<Value>, String> {
    let url = format!("{}/repos/{}/git/trees/HEAD?recursive=1", API, full_name);
    let (status, value) = gh_json(&url, token)?;
    if status != 200 {
        return Err(gh_error_message(&value, status));
    }
    let tree = value
        .get("tree")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(tree
        .into_iter()
        .filter_map(|entry| {
            let path = entry.get("path").and_then(|v| v.as_str())?.to_string();
            let kind = match entry.get("type").and_then(|v| v.as_str()) {
                Some("tree") => "tree",
                Some("blob") => "blob",
                _ => return None,
            };
            let name = path.rsplit('/').next().unwrap_or(&path).to_string();
            Some(json!({ "path": path, "name": name, "kind": kind }))
        })
        .collect())
}

#[tauri::command]
async fn get_repo_tree(full_name: String, token: String) -> Result<Value, String> {
    run_blocking(move || Ok(Value::Array(fetch_tree(&full_name, &token)?))).await
}

#[tauri::command]
async fn get_source_count(full_name: String, token: String) -> Result<Value, String> {
    run_blocking(move || {
        let tree = fetch_tree(&full_name, &token)?;
        let n = tree
            .iter()
            .filter(|e| e.get("kind").and_then(|k| k.as_str()) == Some("blob"))
            .count();
        Ok(json!(n))
    })
    .await
}

// ---------------------------------------------------------------------------
// 下载管理
// ---------------------------------------------------------------------------

struct Active {
    id: String,
    name: String,
    url: String,
    path: String,
    total: AtomicU64,
    done: AtomicU64,
    status: Mutex<String>,
    speed: Mutex<String>,
    error: Mutex<Option<String>>,
    digest: String,
    speed_kb: u64,
    cancel: AtomicBool,
    paused: AtomicBool,
    last_done: AtomicU64,
    last_t: Mutex<Instant>,
    started: Instant,
}

#[derive(Clone)]
struct Hist {
    name: String,
    path: String,
    total: u64,
    done: u64,
    status: String,
    finished: String,
}

fn downloads_history_path() -> PathBuf {
    data_dir().join("downloads_history.json")
}

fn load_downloads_history() -> Vec<Hist> {
    let text = match fs::read_to_string(downloads_history_path()) { Ok(t) => t, Err(_) => return Vec::new() };
    let value: Value = match serde_json::from_str(&text) { Ok(v) => v, Err(_) => return Vec::new() };
    let arr = if value.is_array() { value.as_array().cloned().unwrap_or_default() } else { value.get("history").and_then(|v| v.as_array()).cloned().unwrap_or_default() };
    arr.into_iter().filter_map(|it| {
        Some(Hist {
            name: it.get("name")?.as_str()?.to_string(),
            path: it.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            total: it.get("total").and_then(|v| v.as_u64()).unwrap_or(0),
            done: it.get("done").and_then(|v| v.as_u64()).unwrap_or(0),
            status: it.get("status").and_then(|v| v.as_str()).unwrap_or("已完成").to_string(),
            finished: it.get("finished").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        })
    }).collect()
}

fn save_downloads_history(list: &[Hist]) {
    let arr: Vec<Value> = list.iter().map(|h| json!({
        "name": h.name, "path": h.path, "total": h.total, "done": h.done, "status": h.status, "finished": h.finished
    })).collect();
    if let Ok(text) = serde_json::to_string_pretty(&arr) { let _ = fs::write(downloads_history_path(), text); }
}

struct DlState {
    active: Vec<Arc<Active>>,
    history: Vec<Hist>,
    seq: u64,
}

struct AppState {
    dl: Arc<Mutex<DlState>>,
}

impl Active {
    fn set_status(&self, s: &str) {
        *self.status.lock().unwrap() = s.to_string();
    }
    fn status(&self) -> String {
        self.status.lock().unwrap().clone()
    }
}

fn mirror_urls(url: &str) -> Vec<String> {
    vec![
        url.to_string(),
        format!("https://gh-proxy.com/{}", url),
        format!("https://ghproxy.net/{}", url),
    ]
}

fn sha256_file(path: &std::path::Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn normalize_digest(digest: &str) -> Option<String> {
    let d = digest.trim();
    if d.is_empty() {
        return None;
    }
    let value = d.strip_prefix("sha256:").unwrap_or(d);
    if value.len() == 64 && value.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(value.to_lowercase())
    } else {
        None
    }
}

fn run_download(active: Arc<Active>) -> Result<(), String> {
    active.set_status("连接中");
    let part = PathBuf::from(format!("{}.part", active.path));

    let mut last_err: Option<String> = None;
    for url in mirror_urls(&active.url) {
        let mut resume_from = 0u64;
        if let Ok(meta) = fs::metadata(&part) {
            resume_from = meta.len();
        }
        if active.cancel.load(Ordering::SeqCst) {
            return Err("已取消".to_string());
        }
        let cli = client();
        let mut rb = cli.get(&url);
        if resume_from > 0 {
            rb = rb.header("Range", format!("bytes={}-", resume_from));
        }
        let mut resp = match rb.send() {
            Ok(r) => r,
            Err(e) => {
                last_err = Some(e.to_string());
                continue;
            }
        };
        let code = resp.status().as_u16();
        if code >= 400 {
            last_err = Some(format!("HTTP {}", code));
            continue;
        }
        // 服务器忽略了 Range（返回 200），从头开始
        if resume_from > 0 && code == 200 {
            resume_from = 0;
            let _ = fs::remove_file(&part);
        }
        let total = resp
            .content_length()
            .map(|len| len + resume_from)
            .unwrap_or(0);
        active.total.store(total, Ordering::SeqCst);
        active.done.store(resume_from, Ordering::SeqCst);

        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&part)
            .map_err(|e| e.to_string())?;

        active.set_status("下载中");
        let limit_bps = active.speed_kb as f64 * 1024.0;
        let mut session_bytes: u64 = 0;
        let session_start = Instant::now();
        let mut buf = vec![0u8; 64 * 1024];
        let mut stream_err: Option<String> = None;

        loop {
            if active.cancel.load(Ordering::SeqCst) {
                drop(file);
                let _ = fs::remove_file(&part);
                return Err("已取消".to_string());
            }
            if active.paused.load(Ordering::SeqCst) {
                active.set_status("已暂停");
                std::thread::sleep(Duration::from_millis(150));
                continue;
            }
            if active.status() == "已暂停" {
                active.set_status("下载中");
            }
            let n = match resp.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) => {
                    stream_err = Some(e.to_string());
                    break;
                }
            };
            file.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            let done = active.done.fetch_add(n as u64, Ordering::SeqCst) + n as u64;
            session_bytes += n as u64;

            if limit_bps > 0.0 {
                let expected = session_bytes as f64 / limit_bps;
                let elapsed = session_start.elapsed().as_secs_f64();
                if expected > elapsed {
                    std::thread::sleep(Duration::from_secs_f64(expected - elapsed));
                }
            }
            if total > 0 && done >= total {
                break;
            }
        }
        file.flush().ok();
        drop(file);

        if let Some(e) = stream_err {
            last_err = Some(e);
            continue;
        }

        // 完整性校验
        if let Some(expected) = normalize_digest(&active.digest) {
            let actual = sha256_file(&part)?;
            if actual != expected {
                let _ = fs::remove_file(&part);
                return Err("sha256 校验失败".to_string());
            }
        }
        fs::rename(&part, &active.path).map_err(|e| e.to_string())?;
        let final_size = fs::metadata(&active.path).map(|m| m.len()).unwrap_or(0);
        active.done.store(final_size, Ordering::SeqCst);
        active.total.store(final_size, Ordering::SeqCst);
        return Ok(());
    }
    Err(last_err.unwrap_or_else(|| "所有镜像均不可用".to_string()))
}

fn spawn_worker(shared: Arc<Mutex<DlState>>, active: Arc<Active>) {
    std::thread::spawn(move || {
        let result = run_download(active.clone());
        let elapsed = active.started.elapsed();
        let status = match result {
            Ok(()) => "已完成".to_string(),
            Err(e) if e == "已取消" => "已取消".to_string(),
            Err(e) => {
                *active.error.lock().unwrap() = Some(e.clone());
                let low = e.to_lowercase();
                if low.contains("timeout") || e.contains("超时") { "已超时".to_string() } else { format!("失败：{}", e) }
            }
        };
        active.set_status(&status);
        let done = active.done.load(Ordering::SeqCst);
        let total = active.total.load(Ordering::SeqCst);
        let mut st = shared.lock().unwrap();
        st.active.retain(|a| a.id != active.id);
        st.history.insert(
            0,
            Hist {
                name: active.name.clone(),
                path: active.path.clone(),
                total,
                done,
                status,
                finished: dur_str(elapsed),
            },
        );
        save_downloads_history(&st.history);
    });
}

// ---------------------------------------------------------------------------
// 命令：下载
// ---------------------------------------------------------------------------

#[tauri::command]
fn start_download(
    state: State<AppState>,
    url: String,
    name: String,
    dir: String,
    speed_kb: u64,
    digest: String,
) -> Result<String, String> {
    let dir_path = PathBuf::from(&dir);
    if !dir_path.exists() {
        fs::create_dir_all(&dir_path).map_err(|e| e.to_string())?;
    }
    let file_name = sanitize_name(&name);
    let path = dir_path.join(&file_name);

    let id = {
        let mut st = state.dl.lock().unwrap();
        st.seq += 1;
        format!("dl{}", st.seq)
    };
    let active = Arc::new(Active {
        id: id.clone(),
        name: file_name,
        url,
        path: path.to_string_lossy().to_string(),
        total: AtomicU64::new(0),
        done: AtomicU64::new(0),
        status: Mutex::new("准备中".to_string()),
        speed: Mutex::new("—".to_string()),
        error: Mutex::new(None),
        digest,
        speed_kb,
        cancel: AtomicBool::new(false),
        paused: AtomicBool::new(false),
        last_done: AtomicU64::new(0),
        last_t: Mutex::new(Instant::now()),
        started: Instant::now(),
    });
    {
        let mut st = state.dl.lock().unwrap();
        st.active.push(active.clone());
    }
    spawn_worker(state.dl.clone(), active);
    Ok(id)
}

fn sanitize_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c })
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').to_string();
    if cleaned.is_empty() {
        "download.bin".to_string()
    } else {
        cleaned
    }
}

fn find_active(state: &State<AppState>, id: &str) -> Option<Arc<Active>> {
    let st = state.dl.lock().unwrap();
    st.active.iter().find(|a| a.id == id).cloned()
}

#[tauri::command]
fn pause_download(state: State<AppState>, id: String) {
    if let Some(a) = find_active(&state, &id) {
        a.paused.store(true, Ordering::SeqCst);
        a.set_status("已暂停");
    }
}

#[tauri::command]
fn resume_download(state: State<AppState>, id: String) {
    if let Some(a) = find_active(&state, &id) {
        a.paused.store(false, Ordering::SeqCst);
        a.set_status("下载中");
    }
}

#[tauri::command]
fn cancel_download(state: State<AppState>, id: String) {
    if let Some(a) = find_active(&state, &id) {
        a.cancel.store(true, Ordering::SeqCst);
        a.set_status("取消中…");
    }
}

#[tauri::command]
fn get_downloads(state: State<AppState>) -> Value {
    let st = state.dl.lock().unwrap();
    let active: Vec<Value> = st
        .active
        .iter()
        .map(|a| {
            let done = a.done.load(Ordering::SeqCst);
            let total = a.total.load(Ordering::SeqCst);
            // 速度采样
            let speed = {
                let now = Instant::now();
                let mut lt = a.last_t.lock().unwrap();
                let last_done = a.last_done.load(Ordering::SeqCst);
                let dt = now.duration_since(*lt).as_secs_f64();
                if dt >= 0.4 {
                    let bps = (done.saturating_sub(last_done)) as f64 / dt;
                    *lt = now;
                    a.last_done.store(done, Ordering::SeqCst);
                    let s = fmt_speed(bps);
                    *a.speed.lock().unwrap() = s.clone();
                    s
                } else {
                    a.speed.lock().unwrap().clone()
                }
            };
            json!({
                "id": a.id,
                "name": a.name,
                "status": a.status(),
                "done": done,
                "total": total,
                "speed": speed,
                "path": a.path
            })
        })
        .collect();
    let history: Vec<Value> = st
        .history
        .iter()
        .map(|h| {
            json!({
                "name": h.name,
                "path": h.path,
                "total": h.total,
                "done": h.done,
                "status": h.status,
                "finished": h.finished
            })
        })
        .collect();
    json!({ "active": active, "history": history })
}

#[tauri::command]
fn clear_history(state: State<AppState>) {
    let mut st = state.dl.lock().unwrap();
    st.history.clear();
    save_downloads_history(&st.history);
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

fn main() {
    let shared = Arc::new(Mutex::new(DlState {
        active: Vec::new(),
        history: load_downloads_history(),
        seq: 0,
    }));

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .manage(AppState { dl: shared })
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "显示窗口", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;
            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::DoubleClick { .. } = event {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                });
            if let Some(icon) = app.default_window_icon().cloned() {
                tray = tray.icon(icon);
            }
            tray.build(app)?;

            if let Some(window) = app.get_webview_window("main") {
                let w = window.clone();
                window.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        if load_settings().close_to_tray {
                            api.prevent_close();
                            let _ = w.hide();
                        }
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            save_settings,
            get_default_download_dir,
            path_exists,
            pick_folder,
            get_token_history,
            merge_token_history,
            clear_token_history,
            open_url,
            open_external,
            open_path,
            get_rate_limit,
            search_repos,
            get_repo_by_url,
            get_readme,
            get_repo_readme_file,
            get_repo_tree,
            get_source_count,
            start_download,
            pause_download,
            resume_download,
            cancel_download,
            get_downloads,
            clear_history
        ])
        .run(tauri::generate_context!())
        .expect("运行 GithubSearch 失败");
}
