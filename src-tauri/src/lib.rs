// morrow's native side: the window, the vault on disk, sync, the assistant's network calls and updates.
// the interface reaches it only through the commands below, the same calls the electron versions answered
// a phone leaves out the window, tray and keychain parts, which leaves a few helpers unused there
#![cfg_attr(mobile, allow(dead_code, unused_mut))]

#[cfg(desktop)]
mod acp;
mod ai;
mod background;
mod browser_tabs;
mod cloud;
#[cfg(target_os = "android")]
mod device;
mod mcp;
mod native;
mod open_apps;
mod paths;
mod spell;
mod sync;
mod updates;
mod vault;
mod vault_catalog;

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{
    AppHandle, Emitter, Manager, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

const KEEP_BACKUPS: usize = 20;
const MAX_BACKUP_BYTES: usize = 512 * 1024 * 1024;
const MAX_PASTED_IMAGE_BYTES: usize = 25 * 1024 * 1024;
const FILE_SCHEME: &str = "morrow-file";

// the window's first colours, before the interface says which theme it uses
const LIGHT: tauri::window::Color = tauri::window::Color(0xf8, 0xf8, 0xf7, 0xff);
const DARK: tauri::window::Color = tauri::window::Color(0x20, 0x20, 0x20, 0xff);

static READY_TO_CLOSE: AtomicBool = AtomicBool::new(false);
static CLOSE_REQUEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);
static CLOSE_VETO_SEQUENCE: AtomicU64 = AtomicU64::new(0);

type Res<T> = Result<T, String>;

fn opener_result_to_io(result: Result<(), tauri_plugin_opener::Error>) -> std::io::Result<()> {
    result.map_err(|error| match error {
        tauri_plugin_opener::Error::Io(error) => error,
        error => std::io::Error::other(error.to_string()),
    })
}

fn platform() -> &'static str {
    // the names node used, which the interface already knows
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn main_window<R: Runtime>(app: &AppHandle<R>) -> Option<WebviewWindow<R>> {
    app.get_webview_window("main")
}

fn to_window<R: Runtime>(app: &AppHandle<R>, event: &str, payload: impl serde::Serialize + Clone) {
    let _ = app.emit_to("main", event, payload);
}

fn bring_forward<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = main_window(app) {
        #[cfg(desktop)]
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

// the sites shown in a page's frames, websites and youtube videos, which may load in the window
fn framed_sites() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static SITES: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    SITES.get_or_init(|| {
        std::sync::Mutex::new(std::collections::HashSet::from([
            "https://www.youtube-nocookie.com".to_string(),
        ]))
    })
}

fn site_of(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    (parsed.scheme() == "https").then(|| parsed.origin().ascii_serialization())
}

fn framed(url: &str) -> bool {
    site_of(url).is_some_and(|site| {
        framed_sites()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .contains(&site)
    })
}

// a website about to be shown in a page's frame. its frames are sandboxed, they can't move the window
#[tauri::command]
fn allow_frame(url: String) -> bool {
    let Some(site) = site_of(&url) else {
        return false;
    };
    framed_sites()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .insert(site);
    true
}

// the quick capture box, made the first time and kept hidden between notes. it shows the same app as the
// main window, which sees it is the box and draws only that
#[cfg(desktop)]
fn open_capture<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("capture") {
        let _ = window.center();
        let _ = window.show();
        let _ = window.set_focus();
        let _ = window.emit("morrow:capture-open", ());
        return;
    }
    let script = format!(
        "{} Object.defineProperty(window, '__MORROW_CAPTURE__', {{ value: true }});",
        info_script()
    );
    let built = WebviewWindowBuilder::new(app, "capture", WebviewUrl::App("index.html".into()))
        .title("Quick capture")
        .inner_size(560.0, 196.0)
        .resizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .center()
        .visible(false)
        .initialization_script(script)
        .disable_drag_drop_handler();
    // the same web view as the main window's, which windows only shares when it was started the same way
    #[cfg(windows)]
    let built = built.additional_browser_args(&native::browser_args());
    let built = built.build();
    let window = match built {
        Ok(window) => window,
        Err(error) => {
            eprintln!("the quick capture box could not open: {error}");
            return;
        }
    };
    {
        let dark = matches!(window.theme(), Ok(tauri::Theme::Dark));
        let _ = window.set_background_color(Some(if dark { DARK } else { LIGHT }));
        let _ = window.show();
        let _ = window.set_focus();
        // clicking away puts it back out of sight, the way the system's own boxes go
        let handle = window.clone();
        window.on_window_event(move |event| {
            if let tauri::WindowEvent::Focused(false) = event {
                let _ = handle.hide();
            }
        });
    }
}

#[cfg(not(desktop))]
fn open_capture<R: Runtime>(_app: &AppHandle<R>) {}

// the quick capture box opened from inside morrow, the same as its shortcut from anywhere. async, a window
// made while a command holds the main thread would wait on it forever on windows
#[tauri::command]
async fn capture_open<R: Runtime>(app: AppHandle<R>) {
    open_capture(&app);
}

// a note from the quick capture box goes to today's note, which the main window writes
#[tauri::command]
fn capture_submit<R: Runtime>(app: AppHandle<R>, text: String) {
    to_window(&app, "morrow:capture-text", text);
    if let Some(window) = app.get_webview_window("capture") {
        let _ = window.hide();
    }
}

#[tauri::command]
fn capture_hide<R: Runtime>(app: AppHandle<R>) {
    if let Some(window) = app.get_webview_window("capture") {
        let _ = window.hide();
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundSettings {
    // morrow opens when the computer starts
    launch_at_startup: bool,
    start_minimized: bool,
    quick_capture: bool,
}

#[tauri::command]
fn background_settings<R: Runtime>(app: AppHandle<R>) -> BackgroundSettings {
    let saved = background::read();
    #[cfg(desktop)]
    let launch_at_startup = {
        use tauri_plugin_autostart::ManagerExt;
        app.autolaunch().is_enabled().unwrap_or(false)
    };
    #[cfg(not(desktop))]
    let launch_at_startup = {
        let _ = &app;
        false
    };
    BackgroundSettings {
        launch_at_startup,
        start_minimized: saved.start_minimized,
        quick_capture: saved.quick_capture,
    }
}

#[tauri::command]
fn set_background_settings<R: Runtime>(app: AppHandle<R>, settings: BackgroundSettings) -> Res<()> {
    background::write(&background::Background {
        start_minimized: settings.start_minimized,
        quick_capture: settings.quick_capture,
    })?;
    #[cfg(desktop)]
    {
        use tauri_plugin_autostart::ManagerExt;
        use tauri_plugin_global_shortcut::GlobalShortcutExt;
        let launcher = app.autolaunch();
        if settings.launch_at_startup != launcher.is_enabled().unwrap_or(false) {
            if settings.launch_at_startup {
                launcher.enable().map_err(|error| error.to_string())?;
            } else {
                launcher.disable().map_err(|error| error.to_string())?;
            }
        }
        let shortcuts = app.global_shortcut();
        let registered = shortcuts.is_registered(background::CAPTURE_SHORTCUT);
        if settings.quick_capture && !registered {
            shortcuts
                .register(background::CAPTURE_SHORTCUT)
                .map_err(|error| error.to_string())?;
        } else if !settings.quick_capture && registered {
            let _ = shortcuts.unregister(background::CAPTURE_SHORTCUT);
        }
    }
    #[cfg(not(desktop))]
    let _ = &app;
    Ok(())
}

fn is_web_url(url: &str) -> bool {
    if url.len() > 8_192 || url.chars().any(char::is_control) {
        return false;
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return url::Url::parse(url).is_ok_and(|parsed| {
            matches!(parsed.scheme(), "http" | "https")
                && parsed.host_str().is_some()
                && parsed.username().is_empty()
                && parsed.password().is_none()
        });
    }
    if lower.starts_with("mailto:") {
        return url::Url::parse(url)
            .is_ok_and(|parsed| parsed.scheme() == "mailto" && !parsed.path().is_empty());
    }
    if let Some(rest) = lower.strip_prefix("tel:") {
        let mut chars = rest.chars();
        let first_ok = match chars.next() {
            Some('+') => chars.clone().next().is_some_and(|c| c.is_ascii_digit()),
            Some(c) => c.is_ascii_digit(),
            None => false,
        };
        return first_ok && chars.all(|c| c.is_ascii_digit());
    }
    false
}

// blocking work, files above all, runs off the threads that answer the interface
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Res<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| error.to_string())
}

// ---- the app

#[tauri::command]
fn close_ready<R: Runtime>(app: AppHandle<R>, attempt: u64, ready: bool) {
    if attempt != CLOSE_REQUEST_SEQUENCE.load(Ordering::SeqCst) {
        return;
    }
    if !ready {
        CLOSE_VETO_SEQUENCE.store(attempt, Ordering::SeqCst);
        return;
    }
    READY_TO_CLOSE.store(true, Ordering::SeqCst);
    if let Some(window) = main_window(&app) {
        let _ = window.close();
    }
}

#[tauri::command]
fn set_theme<R: Runtime>(window: WebviewWindow<R>, theme: String, color: Option<String>) {
    // the page's own colour when it sends one, a colour theme changes it
    let page = color.filter(|hex| {
        hex.len() == 7 && hex.starts_with('#') && hex[1..].chars().all(|c| c.is_ascii_hexdigit())
    });
    let background = page
        .as_deref()
        .and_then(|hex| {
            let channel = |at: usize| u8::from_str_radix(&hex[at..at + 2], 16).ok();
            Some(tauri::window::Color(
                channel(1)?,
                channel(3)?,
                channel(5)?,
                0xff,
            ))
        })
        .unwrap_or(if theme == "dark" { DARK } else { LIGHT });
    let _ = window.set_background_color(Some(background));
    #[cfg(target_os = "android")]
    {
        let dark = theme == "dark";
        // the colour of the page itself, so the strips beside the notch and behind the status bar read as
        // part of it
        let hex = page.unwrap_or_else(|| if dark { "#191919" } else { "#ffffff" }.to_string());
        device::set_theme(window.app_handle(), dark, hex);
    }
}

#[derive(serde::Serialize)]
struct SpellLanguages {
    chosen: Vec<String>,
    system: Vec<String>,
    // the system checks in all its languages by itself and there is nothing to pick, as on macos
    automatic: bool,
    // morrow checks the page's words itself, with a dictionary fetched for each language, as on windows
    own: bool,
}

#[tauri::command]
fn spell_languages() -> SpellLanguages {
    SpellLanguages {
        chosen: native::chosen_spell_languages(),
        system: native::system_spell_languages(),
        automatic: !cfg!(any(target_os = "linux", windows)),
        own: cfg!(windows),
    }
}

// true when the languages only apply once morrow opens again
#[tauri::command]
fn set_spell_languages<R: Runtime>(
    window: WebviewWindow<R>,
    languages: Vec<String>,
) -> Result<bool, String> {
    spell::forget_failures();
    native::set_spell_languages(&window, &languages)
}

// the words of a page no language picked for spelling knows, on windows where the web view can't check
// several languages
#[tauri::command]
async fn spell_check(words: Vec<String>) -> spell::Checked {
    spell::check(words).await
}

#[tauri::command]
async fn spell_suggest(word: String) -> Vec<String> {
    spell::suggest(word).await
}

#[tauri::command]
fn spell_add(word: String) -> Res<()> {
    spell::add_word(&word)
}

#[tauri::command]
fn set_zoom<R: Runtime>(window: WebviewWindow<R>, factor: f64) {
    let _ = window.set_zoom(factor.clamp(0.3, 5.0));
}

#[tauri::command]
fn open_external<R: Runtime>(app: AppHandle<R>, url: String) -> Res<()> {
    if !is_web_url(&url) {
        return Err("This link cannot be opened in the system browser.".into());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|error| format!("Could not open the link in the system browser: {error}"))
}

#[tauri::command]
fn copy_text<R: Runtime>(app: AppHandle<R>, text: String) -> bool {
    app.clipboard().write_text(text).is_ok()
}

const CLIPBOARD_MEDIA: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "mp3", "wav", "ogg", "m4a", "flac",
    "mp4", "webm", "mov", "m4v", "pdf",
];

// pictures, sound, video and pdfs copied in the file manager, by path
#[tauri::command]
fn clipboard_files() -> Vec<String> {
    native::clipboard_files()
        .into_iter()
        .filter(|path| {
            Path::new(path)
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| CLIPBOARD_MEDIA.contains(&ext.to_ascii_lowercase().as_str()))
        })
        .collect()
}

// one of those files, read only while it is still on the clipboard, so the page can't read any other file
#[tauri::command]
fn read_clipboard_file(path: String) -> Res<Response> {
    if !clipboard_files().contains(&path) {
        return Err("Not on the clipboard.".into());
    }
    let size = std::fs::metadata(&path)
        .map_err(|error| error.to_string())?
        .len();
    if size > 100 * 1024 * 1024 {
        return Err("Too large.".into());
    }
    Ok(Response::new(
        std::fs::read(&path).map_err(|error| error.to_string())?,
    ))
}

// text and html together, so pictures copied with the words reach other apps too. this comes just after
// the web view wrote its own copy, and on windows the clipboard can still be held by it for a moment, so a
// write that fails is tried again rather than leaving the copy without its pictures
#[tauri::command]
async fn copy_rich<R: Runtime>(app: AppHandle<R>, text: String, html: String) -> bool {
    for _ in 0..12 {
        if app
            .clipboard()
            .write_html(html.clone(), Some(text.clone()))
            .is_ok()
        {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    }
    false
}

// a calendar subscribed to by its address, such as the secret .ics link google calendar or outlook give.
// fetched here rather than in the page, which those servers refuse. webcal:// is the same as https://
#[tauri::command]
async fn fetch_calendar(url: String) -> Res<String> {
    let lower = url.to_ascii_lowercase();
    let url = if lower.starts_with("webcal://") {
        format!("https://{}", &url["webcal://".len()..])
    } else if lower.starts_with("https://") || lower.starts_with("http://") {
        url
    } else {
        return Err("Not allowed.".into());
    };
    let client = reqwest::Client::builder()
        .user_agent(concat!("Morrow/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| error.to_string())?;
    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("The calendar answered {}.", response.status()));
    }
    if response.content_length().unwrap_or(0) > 8 * 1024 * 1024 {
        return Err("Too large.".into());
    }
    let bytes = response.bytes().await.map_err(|error| error.to_string())?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("Too large.".into());
    }
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if !text.trim_start().starts_with("BEGIN:VCALENDAR") {
        return Err("Not a calendar.".into());
    }
    Ok(text)
}

// a picture another app put on the clipboard as a file on this computer, the way word, outlook and
// libreoffice copy the pictures among words. read only when the clipboard's html names that very file, so
// the page can't read any other one
#[tauri::command]
fn read_pasted_picture(src: String) -> Res<Response> {
    #[cfg(mobile)]
    {
        let _ = src;
        Err("Not available on this phone.".into())
    }
    #[cfg(desktop)]
    read_pasted_file(&src)
}

#[cfg(desktop)]
fn read_pasted_file(src: &str) -> Res<Response> {
    let src = src.to_string();
    let html = arboard::Clipboard::new()
        .and_then(|mut clipboard| clipboard.get().html())
        .map_err(|error| error.to_string())?;
    if !html.contains(&src) && !html.contains(&src.replace('&', "&amp;")) {
        return Err("Not on the clipboard.".into());
    }
    let path = url::Url::parse(&src)
        .ok()
        .filter(|url| url.scheme() == "file")
        .and_then(|url| url.to_file_path().ok())
        .ok_or_else(|| "Not a file.".to_string())?;
    let picture = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            [
                "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "tif", "tiff",
            ]
            .contains(&ext.to_ascii_lowercase().as_str())
        });
    if !picture {
        return Err("Not a picture.".into());
    }
    let size = std::fs::metadata(&path)
        .map_err(|error| error.to_string())?
        .len();
    if size as usize > MAX_PASTED_IMAGE_BYTES {
        return Err("Too large.".into());
    }
    Ok(Response::new(
        std::fs::read(&path).map_err(|error| error.to_string())?,
    ))
}

// a picture pasted from the web or another app is saved into the vault, so it stays when its link expires.
// the start of a web page, for the title and description a bookmark or a link mention shows. only asked
// for when a link is turned into one, opening a page never contacts anyone
#[tauri::command]
async fn fetch_page_head(url: String) -> Res<String> {
    let lower = url.to_ascii_lowercase();
    if !lower.starts_with("https://") && !lower.starts_with("http://") {
        return Err("Not allowed.".into());
    }
    let client = reqwest::Client::builder()
        .user_agent(concat!(
            "Mozilla/5.0 (compatible; Morrow/",
            env!("CARGO_PKG_VERSION"),
            ")"
        ))
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|error| error.to_string())?;
    let mut response = client
        .get(&url)
        .header("accept", "text/html")
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let html = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("html"));
    if !response.status().is_success() || !html {
        return Err("Not a page.".into());
    }
    // the head is near the top, the rest of a long page is never read
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        bytes.extend_from_slice(&chunk);
        if bytes.len() > 512 * 1024 {
            break;
        }
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

// fetched here rather than in the page, which most image hosts would refuse
#[tauri::command]
async fn fetch_image(url: String) -> Res<Response> {
    if !url.to_ascii_lowercase().starts_with("http://")
        && !url.to_ascii_lowercase().starts_with("https://")
    {
        return Err("Not allowed.".into());
    }
    let client = reqwest::Client::builder()
        .user_agent(concat!("Morrow/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| error.to_string())?;
    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let kind = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if !response.status().is_success() || !kind.starts_with("image/") {
        return Err("Not a picture.".into());
    }
    if response.content_length().unwrap_or(0) as usize > MAX_PASTED_IMAGE_BYTES {
        return Err("Too large.".into());
    }
    let bytes = response.bytes().await.map_err(|error| error.to_string())?;
    if bytes.len() > MAX_PASTED_IMAGE_BYTES {
        return Err("Too large.".into());
    }
    // the type goes first, on a line of its own, then the bytes
    let mut body = format!("{kind}\n").into_bytes();
    body.extend_from_slice(&bytes);
    Ok(Response::new(body))
}

#[tauri::command]
fn show_data_folder<R: Runtime>(app: AppHandle<R>) {
    let _ = app
        .opener()
        .open_path(paths::data_dir().to_string_lossy(), None::<&str>);
}

fn backups_dir() -> PathBuf {
    paths::data_dir().join("Backups")
}

#[tauri::command]
fn show_backups<R: Runtime>(app: AppHandle<R>) {
    let _ = std::fs::create_dir_all(backups_dir());
    let _ = app
        .opener()
        .open_path(backups_dir().to_string_lossy(), None::<&str>);
}

// writes to a temporary file first so a crash never leaves a half written backup, keeps the last twenty
#[tauri::command]
async fn write_backup(json: String) -> Value {
    if json.len() > MAX_BACKUP_BYTES {
        return json!({ "ok": false, "error": "Invalid backup data." });
    }
    let result = blocking(move || -> std::io::Result<PathBuf> {
        let dir = backups_dir();
        std::fs::create_dir_all(&dir)?;
        let stamp = native::iso_stamp();
        let target = dir.join(format!("morrow-backup-{stamp}.json"));
        paths::write_atomic_plain(&target, json.as_bytes())?;
        let mut names: Vec<String> = std::fs::read_dir(&dir)?
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("morrow-backup-") && name.ends_with(".json"))
            .collect();
        names.sort();
        let extra = names.len().saturating_sub(KEEP_BACKUPS);
        for old in &names[..extra] {
            let _ = std::fs::remove_file(dir.join(old));
        }
        Ok(target)
    })
    .await;
    match result {
        Ok(Ok(path)) => json!({ "ok": true, "path": path.to_string_lossy() }),
        Ok(Err(error)) => json!({ "ok": false, "error": error.to_string() }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

// a reminder from the app, shown by the system
#[tauri::command]
fn notify<R: Runtime>(app: AppHandle<R>, title: String, body: String) {
    let title: String = title.chars().take(200).collect();
    let body: String = body.chars().take(500).collect();
    let _ = app.notification().builder().title(title).body(body).show();
}

// asks where to save, starting in documents with the name given
async fn ask_save_path<R: Runtime>(
    app: &AppHandle<R>,
    title: &str,
    name: &str,
    filter: Option<(&str, &str)>,
) -> Option<PathBuf> {
    let mut dialog = app
        .dialog()
        .file()
        .set_title(title)
        .set_directory(paths::documents_dir())
        .set_file_name(name);
    if let Some((label, extension)) = filter {
        dialog = dialog.add_filter(label, &[extension]);
    }
    #[cfg(desktop)]
    if let Some(window) = main_window(app) {
        dialog = dialog.set_parent(&window);
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    dialog.save_file(move |path| {
        let _ = send.send(path.and_then(|path| path.into_path().ok()));
    });
    receive.await.ok().flatten()
}

// a file the interface made, such as an export or a backup, saved where the person picks
#[tauri::command]
async fn save_file<R: Runtime>(app: AppHandle<R>, request: Request<'_>) -> Res<Value> {
    let name = header(&request, "name").unwrap_or_else(|| "Untitled".into());
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Invalid file data.".into());
    };
    let extension = Path::new(&name)
        .extension()
        .map(|ext| ext.to_string_lossy().into_owned());
    let filter = extension.as_deref().map(|ext| (ext, ext));
    let Some(path) = ask_save_path(&app, "Save", &name, filter).await else {
        return Ok(json!({ "ok": false, "error": null }));
    };
    let data = data.clone();
    let target = path.clone();
    match blocking(move || std::fs::write(&target, data)).await? {
        Ok(()) => Ok(json!({ "ok": true, "path": path.to_string_lossy() })),
        Err(error) => Ok(json!({ "ok": false, "error": error.to_string() })),
    }
}

// prints the page as it looks, with print styles hiding the rest of the app, and saves it where asked
#[tauri::command]
async fn export_pdf<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    name: String,
) -> Value {
    // without a way to print straight to a file, the system's print dialog saves it instead
    if !native::PRINTS_TO_FILE {
        #[cfg(desktop)]
        return match window.print() {
            Ok(()) => json!({ "ok": false, "error": null }),
            Err(error) => json!({ "ok": false, "error": error.to_string() }),
        };
        #[cfg(mobile)]
        return json!({ "ok": false, "error": "Saving as PDF is not available on this device yet." });
    }
    let base = paths::safe_file_name(&name, "Page");
    let Some(path) = ask_save_path(
        &app,
        "Export as PDF",
        &format!("{base}.pdf"),
        Some(("PDF", "pdf")),
    )
    .await
    else {
        return json!({ "ok": false, "error": null });
    };
    // paper is white whatever the theme
    let _ = window.set_background_color(Some(tauri::window::Color(255, 255, 255, 255)));
    let result = native::print_to_pdf(&window, &path).await;
    match result {
        Ok(()) => json!({ "ok": true, "path": path.to_string_lossy() }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

// a picture of part of the window, such as a whole canvas fitted into view, saved where the person picks
#[tauri::command]
async fn export_png<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    name: String,
    area: Value,
) -> Value {
    let numbers: Vec<f64> = ["x", "y", "width", "height"]
        .iter()
        .filter_map(|key| area[key].as_f64())
        .collect();
    if numbers.len() != 4 || numbers.iter().any(|value| !value.is_finite()) {
        return json!({ "ok": false, "error": "Nothing to save." });
    }
    let viewport = area["viewportWidth"].as_f64().unwrap_or(0.0);
    let png = match native::capture(
        &window,
        [numbers[0], numbers[1], numbers[2], numbers[3]],
        viewport,
    )
    .await
    {
        Ok(png) => png,
        Err(error) => return json!({ "ok": false, "error": error }),
    };
    let base = paths::safe_file_name(&name, "Canvas");
    let Some(path) = ask_save_path(
        &app,
        "Save as image",
        &format!("{base}.png"),
        Some(("PNG", "png")),
    )
    .await
    else {
        return json!({ "ok": false, "error": null });
    };
    match std::fs::write(&path, png) {
        Ok(()) => json!({ "ok": true, "path": path.to_string_lossy() }),
        Err(error) => json!({ "ok": false, "error": error.to_string() }),
    }
}

// ---- the vault

fn header(request: &Request<'_>, name: &str) -> Option<String> {
    let value = request.headers().get(name)?.to_str().ok()?;
    percent_encoding::percent_decode_str(value)
        .decode_utf8()
        .ok()
        .map(|text| text.into_owned())
}

#[tauri::command]
async fn vault_state() -> Res<Value> {
    blocking(vault::state).await
}

#[cfg(desktop)]
#[tauri::command]
async fn vault_choose<R: Runtime>(app: AppHandle<R>, start: Option<String>) -> Option<String> {
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Choose a folder for your notes")
        .set_directory(vault::chooser_start(start));
    if let Some(window) = main_window(&app) {
        dialog = dialog.set_parent(&window);
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    dialog.pick_folder(move |path| {
        let _ = send.send(path.and_then(|path| path.into_path().ok()));
    });
    receive
        .await
        .ok()
        .flatten()
        .map(|path| path.to_string_lossy().into_owned())
}

// what another app shared with morrow on android, nothing anywhere else
#[cfg(target_os = "android")]
#[tauri::command]
async fn take_shared<R: Runtime>(app: AppHandle<R>) -> Value {
    let shared = device::take_shared(&app).await;
    json!({ "text": shared.text, "files": shared.files })
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn take_shared() -> Value {
    json!({ "text": null, "files": [] })
}

// a file shared from another app, read once from where the phone copied it and then let go. only files in
// that one folder of morrow's cache can be read this way
#[tauri::command]
fn read_shared_file<R: Runtime>(app: AppHandle<R>, path: String) -> Res<Response> {
    let folder = app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?
        .join("shared");
    let file = Path::new(&path);
    let inside = file.parent().is_some_and(|parent| {
        parent.canonicalize().ok() == folder.canonicalize().ok() && folder.exists()
    });
    if !inside || !file.is_file() {
        return Err("Not a shared file.".into());
    }
    let bytes = std::fs::read(file).map_err(|error| error.to_string())?;
    let _ = std::fs::remove_file(file);
    Ok(Response::new(bytes))
}

// on android a folder that is already on the phone can be opened, once morrow may read files outside its own
// storage. the person is asked for that here, the first time a folder is opened
#[cfg(target_os = "android")]
#[tauri::command]
async fn vault_choose<R: Runtime>(app: AppHandle<R>, start: Option<String>) -> Res<Option<String>> {
    let _ = start;
    if !device::storage_access(&app, true).await? {
        return Err("Morrow needs access to all files to open a folder on this phone.".into());
    }
    device::pick_folder(&app).await
}

#[cfg(all(mobile, not(target_os = "android")))]
#[tauri::command]
async fn vault_choose(_start: Option<String>) -> Option<String> {
    None
}

#[tauri::command]
async fn vault_cloud() -> Res<Value> {
    blocking(|| cloud::status(vault::current())).await
}

#[tauri::command]
async fn vault_copy_into(dir: String) -> Res<Value> {
    blocking(move || vault::copy_into(&dir)).await
}

#[tauri::command]
async fn vault_create_default<R: Runtime>(app: AppHandle<R>) -> Res<String> {
    // Stable Android can put a new vault in the public Documents folder. Candidates always keep it private.
    #[cfg(all(target_os = "android", not(feature = "candidate")))]
    if device::storage_access(&app, true).await.unwrap_or(false) {
        if let Some(documents) = device::documents_folder(&app).await {
            return blocking(move || vault::create_default_in(&documents)).await?;
        }
    }
    let _ = &app;
    blocking(vault::create_default).await?
}

#[tauri::command]
async fn vault_select(dir: String) -> Res<Value> {
    blocking(move || vault::select(&dir)).await
}

#[tauri::command]
async fn vault_forget(dir: String) -> Res<()> {
    blocking(move || vault::forget(&dir)).await?
}

#[tauri::command]
async fn vault_reorder(order: Vec<String>) -> Res<()> {
    blocking(move || vault::reorder(&order)).await?
}

#[tauri::command]
async fn vault_open<R: Runtime>(app: AppHandle<R>) -> Res<Value> {
    blocking(move || {
        revoke_linux_media_capabilities();
        let result = (|| {
            let state = vault::state();
            let Some(current) = state["current"].as_str().map(String::from) else {
                vault::close();
                return Ok(json!({
                    "ok": false,
                    "root": null,
                    "generation": vault::session_generation(),
                    "sessionGeneration": null
                }));
            };
            let handle = app.clone();
            let generation = vault::open(&current, move |changes| {
                to_window(&handle, "vault:changes", changes)
            })?;
            Ok(json!({
                "ok": true,
                "root": current,
                "generation": generation,
                "sessionGeneration": generation
            }))
        })();
        revoke_linux_media_capabilities();
        result
    })
    .await?
}

#[tauri::command]
fn vault_close() {
    revoke_linux_media_capabilities();
    vault::close();
    revoke_linux_media_capabilities();
}

#[tauri::command]
async fn vault_scan() -> Res<Value> {
    blocking(vault::scan).await?
}

#[tauri::command]
async fn vault_apply(ops: Value) -> Res<Vec<Value>> {
    blocking(move || vault::apply(ops)).await
}

#[tauri::command]
async fn vault_read_text(path: String) -> Res<Option<String>> {
    blocking(move || vault::read_text(&path)).await?
}

#[tauri::command]
async fn vault_read_bytes(path: String) -> Res<Response> {
    blocking(move || vault::read_bytes(&path))
        .await?
        .map(Response::new)
        .ok_or_else(|| "missing".into())
}

#[tauri::command]
async fn vault_create_file(request: Request<'_>) -> Res<()> {
    let path = header(&request, "path").ok_or("Invalid path.")?;
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Invalid file data.".into());
    };
    let data = data.clone();
    blocking(move || vault::create_file(&path, &data)).await?
}

#[tauri::command]
async fn vault_replace_file(request: Request<'_>) -> Res<()> {
    let path = header(&request, "path").ok_or("Invalid path.")?;
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Invalid file data.".into());
    };
    let data = data.clone();
    blocking(move || vault::replace_file(&path, &data)).await?
}

#[tauri::command]
async fn vault_exists(path: String) -> Res<bool> {
    blocking(move || vault::path_exists(&path)).await?
}

#[tauri::command]
async fn vault_list(path: String) -> Res<Vec<Value>> {
    blocking(move || vault::list(&path)).await?
}

#[tauri::command]
async fn vault_files_page(
    directory: String,
    generation: u64,
    cursor: Option<String>,
    limit: Option<usize>,
) -> Res<vault::VaultFilePage> {
    blocking(move || vault::list_metadata_page(generation, &directory, cursor.as_deref(), limit))
        .await
}

#[tauri::command]
async fn vault_rename_catalog_file(
    generation: u64,
    path: String,
    name: String,
    expected_size: Option<u64>,
    expected_modified: Option<f64>,
    expected_identity: Option<String>,
) -> Res<vault::VaultFileRenameResult> {
    blocking(move || {
        vault::rename_catalog_file(
            generation,
            &path,
            &name,
            expected_size,
            expected_modified,
            expected_identity.as_deref(),
        )
    })
    .await
}

#[tauri::command]
async fn vault_catalog_read_image(generation: u64, path: String) -> Res<Response> {
    blocking(move || vault::read_catalog_image(generation, &path))
        .await?
        .map(Response::new)
        .map_err(|status| format!("morrow-image:{status:?}"))
}

#[tauri::command]
async fn vault_catalog_read_pdf(generation: u64, path: String) -> Res<Response> {
    blocking(move || vault::read_catalog_pdf(generation, &path))
        .await?
        .map(Response::new)
        .map_err(|status| format!("morrow-pdf:{status:?}"))
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
async fn vault_catalog_media_info(
    generation: u64,
    path: String,
) -> Res<vault::VaultMediaReadResult> {
    blocking(move || vault::catalog_media_info(generation, &path)).await
}

#[cfg(target_os = "linux")]
#[tauri::command]
async fn vault_catalog_media_info(
    generation: u64,
    path: String,
) -> Res<vault::VaultMediaReadResult> {
    Ok(linux_catalog_media_info(generation, path).await)
}

#[cfg(target_os = "linux")]
#[tauri::command]
async fn vault_catalog_media_url<R: Runtime>(
    webview: tauri::Webview<R>,
    generation: u64,
    path: String,
) -> Res<CatalogMediaUrl> {
    if webview.label() != "main" {
        return Err("media previews are available only in the main window".into());
    }
    linux_media_url(generation, path).await
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
fn vault_catalog_media_url<R: Runtime>(
    _webview: tauri::Webview<R>,
    _generation: u64,
    _path: String,
) -> Res<CatalogMediaUrl> {
    Err("the Linux media transport is unavailable on this platform".into())
}

#[cfg(target_os = "linux")]
#[tauri::command]
fn vault_revoke_catalog_media_url<R: Runtime>(
    webview: tauri::Webview<R>,
    capability: String,
) -> Res<()> {
    if webview.label() != "main" {
        return Err("media previews are available only in the main window".into());
    }
    if let Some(state) = LINUX_MEDIA_TRANSPORT.get() {
        if let Some(transport) = state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
        {
            transport.revoke(&capability);
        }
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
fn vault_revoke_catalog_media_url<R: Runtime>(
    _webview: tauri::Webview<R>,
    _capability: String,
) -> Res<()> {
    Err("the Linux media transport is unavailable on this platform".into())
}

#[tauri::command]
async fn vault_catalog_file_action(
    generation: u64,
    path: String,
    action: vault::VaultFileAction,
    application_id: Option<String>,
) -> Res<vault::VaultFileActionResult> {
    blocking(move || {
        vault::act_on_catalog_file_with_application(
            generation,
            &path,
            action,
            application_id.as_deref(),
            |target, action, application_id| {
                let result = match action {
                    vault::VaultFileAction::Open => match application_id {
                        Some(application_id) => {
                            let extension = target
                                .extension()
                                .and_then(|value| value.to_str())
                                .unwrap_or_default();
                            open_apps::invoke_for_extension(extension, application_id, target)
                        }
                        None => opener_result_to_io(tauri_plugin_opener::open_path(
                            target.to_string_lossy().into_owned(),
                            None::<&str>,
                        )),
                    },
                    vault::VaultFileAction::Reveal => {
                        opener_result_to_io(tauri_plugin_opener::reveal_item_in_dir(target))
                    }
                };
                result
            },
        )
    })
    .await
}

#[tauri::command]
async fn vault_open_applications(extension: String) -> Res<Vec<open_apps::OpenApplication>> {
    blocking(move || open_apps::list_for_extension(&extension)).await?
}

// The Android opener keeps using the established mobile command for ordinary system opens. The
// generation-bound catalog action still supplies its safe file selection and stale checks.
#[tauri::command]
async fn vault_open_file<R: Runtime>(
    app: AppHandle<R>,
    generation: u64,
    path: String,
) -> Res<vault::VaultFileActionResult> {
    blocking(move || {
        vault::act_on_catalog_file(
            generation,
            &path,
            vault::VaultFileAction::Open,
            |target, _| {
                app.opener()
                    .open_path(target.to_string_lossy().into_owned(), None::<&str>)
                    .map_err(|error| match error {
                        tauri_plugin_opener::Error::Io(error) => error,
                        error => std::io::Error::other(error.to_string()),
                    })
            },
        )
    })
    .await
}

#[tauri::command]
async fn vault_reveal<R: Runtime>(app: AppHandle<R>, path: Option<String>) -> Res<()> {
    let target = match path.filter(|path| !path.is_empty()) {
        Some(path) => vault::resolve(&path)?,
        None => vault::current().ok_or("No vault is open.")?,
    };
    // a phone has no file manager to reveal a file in, the folder opens in the one it has
    #[cfg(target_os = "android")]
    return device::open_folder(&app, &target).await;
    #[cfg(not(target_os = "android"))]
    app.opener()
        .reveal_item_in_dir(target)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn vault_open_link<R: Runtime>(app: AppHandle<R>, href: String, page_path: Option<String>) -> bool {
    match vault::local_link(&href, page_path.as_deref()) {
        Some(vault::LinkAction::Open(path)) => app
            .opener()
            .open_path(path.to_string_lossy(), None::<&str>)
            .is_ok(),
        Some(vault::LinkAction::Reveal(path)) => app.opener().reveal_item_in_dir(path).is_ok(),
        None => false,
    }
}

// puts a picture from the vault on the clipboard
#[tauri::command]
async fn vault_copy_image<R: Runtime>(app: AppHandle<R>, path: String) -> Res<bool> {
    if !vault::openable(&path) {
        return Ok(false);
    }
    let decoded = blocking(move || {
        let bytes = vault::read_bytes(&path)?;
        image::load_from_memory(&bytes)
            .ok()
            .map(|image| image.to_rgba8())
    })
    .await?;
    let Some(rgba) = decoded else {
        return Ok(false);
    };
    let (width, height) = rgba.dimensions();
    let image = tauri::image::Image::new_owned(rgba.into_raw(), width, height);
    Ok(app.clipboard().write_image(&image).is_ok())
}

#[tauri::command]
async fn vault_manifest() -> Res<serde_json::Map<String, Value>> {
    blocking(vault::manifest).await?
}

#[tauri::command]
async fn vault_identity() -> Res<Value> {
    blocking(vault::identity).await?
}

#[tauri::command]
async fn vault_rename(name: String) -> Res<Value> {
    blocking(move || vault::rename(&name)).await?
}

#[tauri::command]
async fn vault_read_synced(path: String) -> Res<Option<String>> {
    blocking(move || vault::synced_file_base64(&path)).await
}

#[tauri::command]
async fn vault_write_synced(path: String, data: String, expect: Option<String>) -> Res<Value> {
    blocking(move || vault::write_synced(&path, &data, expect)).await?
}

#[tauri::command]
async fn vault_prepare_copy(dir: String, vault_id: String) -> Res<Value> {
    blocking(move || vault::prepare_copy(&dir, &vault_id)).await
}

#[tauri::command]
async fn vault_sync_base(peer_id: String) -> Res<Value> {
    blocking(move || vault::read_sync_base(&peer_id)).await
}

#[tauri::command]
async fn vault_save_sync_base(peer_id: String, files: Value) -> Res<()> {
    blocking(move || vault::write_sync_base(&peer_id, files)).await?
}

// ---- sync

#[tauri::command]
async fn sync_status() -> Res<Value> {
    blocking(sync::status).await
}

#[tauri::command]
async fn sync_enable<R: Runtime>(app: AppHandle<R>, enabled: bool) -> Res<()> {
    if enabled {
        allow_local_network(&app).await;
    }
    blocking(move || sync::set_enabled(enabled)).await
}

// a phone asks to reach the other devices on its network before syncing with them
#[allow(unused_variables)]
async fn allow_local_network<R: Runtime>(app: &AppHandle<R>) {
    #[cfg(target_os = "android")]
    sync::LOCAL_NETWORK_ALLOWED.store(device::local_network(app, true).await, Ordering::Relaxed);
}

#[tauri::command]
async fn sync_name(name: String) -> Res<()> {
    blocking(move || sync::set_name(&name)).await
}

#[tauri::command]
async fn sync_start_pairing<R: Runtime>(app: AppHandle<R>) -> Res<String> {
    allow_local_network(&app).await;
    blocking(sync::start_pairing).await
}

#[tauri::command]
async fn sync_stop_pairing() -> Res<()> {
    blocking(sync::stop_pairing).await
}

#[tauri::command]
async fn sync_pair<R: Runtime>(app: AppHandle<R>, target: Value, code: String) -> Value {
    allow_local_network(&app).await;
    sync::pair(target, code).await
}

#[tauri::command]
async fn sync_forget(id: String) -> Res<()> {
    blocking(move || sync::forget(&id)).await
}

#[tauri::command]
async fn sync_request(peer_id: String, payload: Value) -> Res<Value> {
    sync::request(peer_id, payload).await
}

#[tauri::command]
async fn sync_mark(peer_id: String) -> Res<()> {
    blocking(move || sync::mark(&peer_id)).await
}

// ---- updates, the assistant and mcp

#[tauri::command]
async fn update_check() -> Value {
    match updates::check().await {
        Ok(update) => json!({ "ok": true, "update": update }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

#[tauri::command]
async fn update_install<R: Runtime>(app: AppHandle<R>) -> Value {
    let handle = app.clone();
    match updates::install(&app, move |share| {
        to_window(&handle, "update:progress", share)
    })
    .await
    {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

#[tauri::command]
async fn ai_settings() -> Res<Value> {
    blocking(ai::settings).await
}

#[tauri::command]
async fn ai_configure(patch: Value) -> Res<Value> {
    blocking(move || ai::configure(patch)).await?
}

#[tauri::command]
async fn ai_models() -> Value {
    ai::models().await
}

#[tauri::command]
async fn ai_turn(request: Value) -> Value {
    ai::turn(request).await
}

#[tauri::command]
fn ai_cancel(id: String) {
    ai::cancel(&id);
}

#[tauri::command]
fn mcp_launch<R: Runtime>(app: AppHandle<R>) -> Value {
    mcp::launch(&app)
}

#[tauri::command]
fn mcp_set_enabled(enabled: bool) -> bool {
    mcp::set_enabled(enabled)
}

#[tauri::command]
fn mcp_is_enabled() -> bool {
    mcp::is_enabled()
}

// ---- agent client protocol (acp) local cli agents

#[cfg(desktop)]
fn acp_hooks<R: Runtime>(app: &AppHandle<R>) -> std::sync::Arc<acp::HostHooks> {
    let emit_handle = app.clone();
    let notify_handle = app.clone();
    let mcp_info = mcp::launch(app);
    let mcp_command = if mcp_info["available"].as_bool() == Some(true) {
        Some((
            mcp_info["command"].as_str().unwrap_or("node").to_string(),
            mcp_info["script"].as_str().unwrap_or("").to_string(),
        ))
    } else {
        None
    };
    std::sync::Arc::new(acp::HostHooks {
        emit: Box::new(move |payload| to_window(&emit_handle, "acp:event", payload)),
        notify_if_unfocused: Box::new(move |title, body| {
            let focused = main_window(&notify_handle)
                .and_then(|w| w.is_focused().ok())
                .unwrap_or(false);
            if !focused {
                let t: String = title.chars().take(200).collect();
                let b: String = body.chars().take(500).collect();
                let _ = notify_handle
                    .notification()
                    .builder()
                    .title(t)
                    .body(b)
                    .show();
            }
        }),
        mcp_command,
    })
}

#[cfg(desktop)]
#[tauri::command]
async fn acp_settings() -> Res<Value> {
    blocking(acp::settings).await
}

#[cfg(not(desktop))]
#[tauri::command]
async fn acp_settings() -> Res<Value> {
    Err("ACP agents are only supported on desktop.".into())
}

#[cfg(desktop)]
#[tauri::command]
async fn acp_configure(patch: Value) -> Res<Value> {
    blocking(move || acp::configure(patch)).await?
}

#[cfg(not(desktop))]
#[tauri::command]
async fn acp_configure(_patch: Value) -> Res<Value> {
    Err("ACP agents are only supported on desktop.".into())
}

#[cfg(desktop)]
#[tauri::command]
async fn acp_detect_node() -> Res<Option<String>> {
    blocking(acp::detect_node).await
}

#[cfg(not(desktop))]
#[tauri::command]
async fn acp_detect_node() -> Option<String> {
    None
}

#[cfg(desktop)]
#[tauri::command]
async fn acp_pick_directory<R: Runtime>(
    app: AppHandle<R>,
    start: Option<String>,
) -> Option<String> {
    let initial = start
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .or_else(vault::current)
        .unwrap_or_else(paths::documents_dir);
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Choose working directory for agent")
        .set_directory(initial);
    if let Some(window) = main_window(&app) {
        dialog = dialog.set_parent(&window);
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    dialog.pick_folder(move |path| {
        let _ = send.send(path.and_then(|p| p.into_path().ok()));
    });
    receive
        .await
        .ok()
        .flatten()
        .map(|p| p.to_string_lossy().into_owned())
}

#[cfg(not(desktop))]
#[tauri::command]
async fn acp_pick_directory(_start: Option<String>) -> Option<String> {
    None
}

#[cfg(desktop)]
#[tauri::command]
async fn acp_start_session<R: Runtime>(app: AppHandle<R>, request: Value) -> Value {
    acp::start_or_load_session(
        acp::StartSessionParams {
            client_session_id: request["clientSessionId"]
                .as_str()
                .unwrap_or("")
                .to_string(),
            agent_id: request["agentId"].as_str().unwrap_or("").to_string(),
            existing_agent_session_id: None,
            cwd_override: request["cwd"].as_str().map(String::from),
            mcp_enabled: request["mcpEnabled"].as_bool().unwrap_or(false),
            auto_allow: request["autoAllowPermissions"].as_bool().unwrap_or(false),
            system_notifications: request["systemNotifications"].as_bool().unwrap_or(true),
        },
        acp_hooks(&app),
    )
    .await
}

#[cfg(not(desktop))]
#[tauri::command]
async fn acp_start_session(_request: Value) -> Value {
    json!({ "ok": false, "error": "ACP agents are only supported on desktop." })
}

#[cfg(desktop)]
#[tauri::command]
async fn acp_load_session<R: Runtime>(app: AppHandle<R>, request: Value) -> Value {
    acp::start_or_load_session(
        acp::StartSessionParams {
            client_session_id: request["clientSessionId"]
                .as_str()
                .unwrap_or("")
                .to_string(),
            agent_id: request["agentId"].as_str().unwrap_or("").to_string(),
            existing_agent_session_id: request["agentSessionId"].as_str().map(String::from),
            cwd_override: request["cwd"].as_str().map(String::from),
            mcp_enabled: request["mcpEnabled"].as_bool().unwrap_or(false),
            auto_allow: request["autoAllowPermissions"].as_bool().unwrap_or(false),
            system_notifications: request["systemNotifications"].as_bool().unwrap_or(true),
        },
        acp_hooks(&app),
    )
    .await
}

#[cfg(not(desktop))]
#[tauri::command]
async fn acp_load_session(_request: Value) -> Value {
    json!({ "ok": false, "error": "ACP agents are only supported on desktop." })
}

#[cfg(desktop)]
#[tauri::command]
async fn acp_close_session(client_session_id: String) {
    acp::close_session(&client_session_id).await;
}

#[cfg(not(desktop))]
#[tauri::command]
async fn acp_close_session(_client_session_id: String) {}

#[cfg(desktop)]
#[tauri::command]
async fn acp_prompt(request: Value) -> Value {
    let client_session_id = request["clientSessionId"]
        .as_str()
        .unwrap_or("")
        .to_string();
    let prompt = request["prompt"].as_array().cloned().unwrap_or_default();
    let auto_allow = request["autoAllowPermissions"].as_bool().unwrap_or(false);
    let system_notifications = request["systemNotifications"].as_bool().unwrap_or(true);
    acp::prompt(client_session_id, prompt, auto_allow, system_notifications).await
}

#[cfg(not(desktop))]
#[tauri::command]
async fn acp_prompt(_request: Value) -> Value {
    json!({ "ok": false, "error": "ACP agents are only supported on desktop." })
}

#[cfg(desktop)]
#[tauri::command]
async fn acp_cancel(client_session_id: String) {
    acp::cancel(&client_session_id).await;
}

#[cfg(not(desktop))]
#[tauri::command]
async fn acp_cancel(_client_session_id: String) {}

#[cfg(desktop)]
#[tauri::command]
async fn acp_set_mode(client_session_id: String, mode_id: String) -> Value {
    acp::set_mode(&client_session_id, &mode_id).await
}

#[cfg(not(desktop))]
#[tauri::command]
async fn acp_set_mode(_client_session_id: String, _mode_id: String) -> Value {
    json!({ "ok": false, "error": "ACP agents are only supported on desktop." })
}

#[cfg(desktop)]
#[tauri::command]
async fn acp_set_model(client_session_id: String, model_id: String) -> Value {
    acp::set_model(&client_session_id, &model_id).await
}

#[cfg(not(desktop))]
#[tauri::command]
async fn acp_set_model(_client_session_id: String, _model_id: String) -> Value {
    json!({ "ok": false, "error": "ACP agents are only supported on desktop." })
}

#[cfg(desktop)]
#[tauri::command]
fn acp_respond_permission(request_id: String, option_id: Option<String>) {
    acp::respond_permission(&request_id, option_id);
}

#[cfg(not(desktop))]
#[tauri::command]
fn acp_respond_permission(_request_id: String, _option_id: Option<String>) {}

// ---- files in the vault and on the computer, for pictures, sound and video in pages

fn not_found() -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(404)
        .body(b"Not found".to_vec())
        .expect("valid response")
}

fn file_protocol_webview_allowed(webview_label: &str) -> bool {
    // Vault and local-media files belong to Morrow's main workspace. The quick-capture window
    // does not render those resources, and remote child webviews must never reach this handler.
    webview_label == "main"
}

fn file_protocol_response_for_webview(
    webview_label: &str,
    request: &tauri::http::Request<Vec<u8>>,
    serve: impl FnOnce(&tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    if !file_protocol_webview_allowed(webview_label) {
        return not_found();
    }
    serve(request)
}

// pictures, sound and video a page links to elsewhere on the computer play from where they are, without a
// copy in the vault. only those kinds of file are ever served this way
fn local_media_path(value: &str) -> Option<PathBuf> {
    // the address drops the leading slash, a windows path keeps its drive, C:/folder/file
    let bytes = value.as_bytes();
    let windows_drive =
        bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/';
    let file = if windows_drive {
        PathBuf::from(value)
    } else {
        PathBuf::from(format!("/{value}"))
    };
    let extension = file.extension()?.to_string_lossy().to_ascii_lowercase();
    let media = [
        "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "mp3", "m4a", "wav", "ogg",
        "oga", "flac", "aac", "opus", "weba", "mp4", "m4v", "webm", "mov", "ogv", "mkv",
    ];
    (file.is_absolute() && media.contains(&extension.as_str())).then(|| paths::normalize(&file))
}

// addresses look like morrow-file://localhost/vault/<path> or /local/<path>. windows has no custom schemes in
// its webview, there they arrive as http://morrow-file.localhost/vault/<path>
const MAX_MEDIA_RANGE_BYTES: u64 = 4 * 1024 * 1024;

fn media_generation(query: Option<&str>) -> Result<Option<u64>, ()> {
    let Some(query) = query else {
        return Ok(None);
    };
    let Some((key, value)) = query.split_once('=') else {
        return Err(());
    };
    if key != "generation" || value.is_empty() || value.contains('&') || value.contains('=') {
        return Err(());
    }
    value.parse::<u64>().map(Some).map_err(|_| ())
}

fn requested_byte_range(header: Option<&str>, size: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(header) = header else {
        return Ok(None);
    };
    let Some(value) = header.strip_prefix("bytes=") else {
        return Err(());
    };
    if value.contains(',') || size == 0 {
        return Err(());
    }
    let Some((start, requested_end)) = value.split_once('-') else {
        return Err(());
    };
    if start.is_empty() {
        let suffix = requested_end.parse::<u64>().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let length = suffix.min(size).min(MAX_MEDIA_RANGE_BYTES);
        return Ok(Some((size - length, size - 1)));
    }
    let start = start.parse::<u64>().map_err(|_| ())?;
    if start >= size {
        return Err(());
    }
    let end = if requested_end.is_empty() {
        start
            .saturating_add(MAX_MEDIA_RANGE_BYTES - 1)
            .min(size - 1)
    } else {
        let end = requested_end.parse::<u64>().map_err(|_| ())?;
        if end < start {
            return Err(());
        }
        end.min(size - 1)
            .min(start.saturating_add(MAX_MEDIA_RANGE_BYTES - 1))
    };
    Ok(Some((start, end)))
}

fn range_not_satisfiable(size: u64) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(416)
        .header("Accept-Ranges", "bytes")
        .header("Content-Range", format!("bytes */{size}"))
        .header("Content-Length", "0")
        .body(Vec::new())
        .unwrap_or_else(|_| not_found())
}

fn catalog_media_response(
    request: &tauri::http::Request<Vec<u8>>,
    generation: u64,
    relative: &str,
) -> tauri::http::Response<Vec<u8>> {
    if request.method() != tauri::http::Method::GET && request.method() != tauri::http::Method::HEAD
    {
        return not_found();
    }
    let info = vault::catalog_media_info(generation, relative);
    if info.status != vault::VaultMediaReadStatus::Ready {
        return not_found();
    }
    let size = info.size.unwrap_or_default();
    let range = match requested_byte_range(
        request
            .headers()
            .get("range")
            .and_then(|value| value.to_str().ok()),
        size,
    ) {
        Ok(range) => range,
        Err(()) => return range_not_satisfiable(size),
    };
    let mime = mime_guess::from_path(relative)
        .first_or_octet_stream()
        .to_string();
    let mut builder = tauri::http::Response::builder()
        .header("Content-Type", mime)
        .header("Accept-Ranges", "bytes")
        .header("X-Content-Type-Options", "nosniff")
        .header("Access-Control-Allow-Origin", "*");
    if let Some((start, end)) = range {
        builder = builder
            .status(206)
            .header("Content-Range", format!("bytes {start}-{end}/{size}"))
            .header("Content-Length", (end - start + 1).to_string());
        if request.method() == tauri::http::Method::HEAD {
            return builder.body(Vec::new()).unwrap_or_else(|_| not_found());
        }
        return match vault::read_catalog_media_range(generation, relative, start, end) {
            Ok((actual_size, data))
                if actual_size == size && data.len() as u64 == end - start + 1 =>
            {
                builder.body(data).unwrap_or_else(|_| not_found())
            }
            _ => not_found(),
        };
    }
    builder = builder
        .status(200)
        .header("Content-Length", size.to_string());
    if request.method() == tauri::http::Method::HEAD {
        return builder.body(Vec::new()).unwrap_or_else(|_| not_found());
    }
    // A media GET without Range is kept small. WebViews normally request byte ranges; this fallback
    // supports short fixtures and rejects unbounded reads instead of buffering a long recording.
    if size > MAX_MEDIA_RANGE_BYTES {
        return range_not_satisfiable(size);
    }
    if size == 0 {
        return builder.body(Vec::new()).unwrap_or_else(|_| not_found());
    }
    match vault::read_catalog_media_range(generation, relative, 0, size - 1) {
        Ok((actual_size, data)) if actual_size == size && data.len() as u64 == size => {
            builder.body(data).unwrap_or_else(|_| not_found())
        }
        _ => not_found(),
    }
}

#[derive(Clone, serde::Serialize)]
struct CatalogMediaUrl {
    capability: String,
    url: String,
}

#[cfg(target_os = "linux")]
const LINUX_MEDIA_CAPABILITY_TTL: std::time::Duration = std::time::Duration::from_secs(10 * 60);
#[cfg(target_os = "linux")]
const MAX_LINUX_MEDIA_CAPABILITIES: usize = 128;

#[cfg(target_os = "linux")]
#[derive(Clone)]
struct LinuxMediaCapability {
    generation: u64,
    relative: String,
    expires_at: std::time::Instant,
    cancellation: tokio_util::sync::CancellationToken,
}

#[cfg(target_os = "linux")]
struct LinuxMediaTransport {
    port: u16,
    capabilities: std::sync::Mutex<std::collections::HashMap<String, LinuxMediaCapability>>,
    shutdown: tokio_util::sync::CancellationToken,
    available: std::sync::atomic::AtomicBool,
    server_thread: std::sync::Mutex<Option<std::thread::JoinHandle<()>>>,
    write_idle_timeout: std::time::Duration,
}

#[cfg(target_os = "linux")]
static LINUX_MEDIA_TRANSPORT: std::sync::OnceLock<
    std::sync::Mutex<Option<std::sync::Arc<LinuxMediaTransport>>>,
> = std::sync::OnceLock::new();

#[cfg(target_os = "linux")]
const MAX_LINUX_MEDIA_CONNECTIONS: usize = 32;
#[cfg(target_os = "linux")]
const MAX_LINUX_MEDIA_HEADERS: usize = 32;
#[cfg(target_os = "linux")]
const MAX_LINUX_MEDIA_HEADER_BYTES: usize = 16 * 1024;
#[cfg(target_os = "linux")]
const LINUX_MEDIA_HEADER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
#[cfg(target_os = "linux")]
const LINUX_MEDIA_IO_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

#[cfg(target_os = "linux")]
const MAX_LINUX_MEDIA_BLOCKING_IO: usize = 8;

#[cfg(target_os = "linux")]
static LINUX_MEDIA_BLOCKING_IO: std::sync::OnceLock<std::sync::Arc<tokio::sync::Semaphore>> =
    std::sync::OnceLock::new();

#[cfg(target_os = "linux")]
async fn linux_media_blocking<T, F>(operation: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let budget = LINUX_MEDIA_BLOCKING_IO
        .get_or_init(|| {
            std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_LINUX_MEDIA_BLOCKING_IO))
        })
        .clone();
    let permit = budget
        .try_acquire_owned()
        .map_err(|_| "media I/O capacity is busy".to_string())?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        operation()
    })
    .await
    .map_err(|error| format!("media I/O task failed: {error}"))
}

#[cfg(target_os = "linux")]
async fn linux_catalog_media_info(
    generation: u64,
    relative: String,
) -> vault::VaultMediaReadResult {
    let info = linux_media_blocking(move || {
        let snapshot = match vault::catalog_media_snapshot(generation) {
            Ok(snapshot) => snapshot,
            Err(status) => {
                return vault::VaultMediaReadResult {
                    generation: vault::session_generation(),
                    status,
                    size: None,
                };
            }
        };
        vault::catalog_media_info_from_snapshot(&snapshot, generation, &relative)
    })
    .await;
    info.unwrap_or_else(|_| vault::VaultMediaReadResult {
        generation: vault::session_generation(),
        status: vault::VaultMediaReadStatus::Failed,
        size: None,
    })
}

#[cfg(target_os = "linux")]
impl LinuxMediaTransport {
    fn start() -> std::io::Result<std::sync::Arc<Self>> {
        Self::start_with_write_idle_timeout(LINUX_MEDIA_IO_IDLE_TIMEOUT)
    }

    fn start_with_write_idle_timeout(
        write_idle_timeout: std::time::Duration,
    ) -> std::io::Result<std::sync::Arc<Self>> {
        let socket = socket2::Socket::new(
            socket2::Domain::IPV4,
            socket2::Type::STREAM,
            Some(socket2::Protocol::TCP),
        )?;
        socket.set_nonblocking(true)?;
        socket.bind(&std::net::SocketAddrV4::new(std::net::Ipv4Addr::LOCALHOST, 0).into())?;
        socket.listen(MAX_LINUX_MEDIA_CONNECTIONS as i32)?;
        let listener: std::net::TcpListener = socket.into();
        let address = listener.local_addr()?;
        let std::net::SocketAddr::V4(address) = address else {
            return Err(std::io::Error::other(
                "media server did not bind IPv4 loopback",
            ));
        };
        if !address.ip().is_loopback() {
            return Err(std::io::Error::other("media server did not bind loopback"));
        }
        let transport = std::sync::Arc::new(Self {
            port: address.port(),
            capabilities: std::sync::Mutex::new(std::collections::HashMap::new()),
            shutdown: tokio_util::sync::CancellationToken::new(),
            available: std::sync::atomic::AtomicBool::new(true),
            server_thread: std::sync::Mutex::new(None),
            write_idle_timeout,
        });
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()?;
        let server_transport = std::sync::Arc::clone(&transport);
        let shutdown = transport.shutdown.clone();
        let server_thread = std::thread::Builder::new()
            .name("morrow-linux-media".into())
            .spawn(move || {
                let loop_transport = std::sync::Arc::clone(&server_transport);
                let result = runtime.block_on(async move {
                    let listener = tokio::net::TcpListener::from_std(listener)?;
                    linux_media_accept_loop(listener, loop_transport, shutdown).await
                });
                if let Err(error) = result {
                    eprintln!("Linux media transport stopped: {error}");
                }
                server_transport.mark_unavailable();
                runtime.shutdown_background();
            })?;
        *transport
            .server_thread
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(server_thread);
        Ok(transport)
    }

    fn issue(&self, generation: u64, relative: &str) -> Res<CatalogMediaUrl> {
        if !self.available.load(std::sync::atomic::Ordering::Acquire)
            || self.shutdown.is_cancelled()
        {
            return Err("media transport is shutting down".into());
        }
        if relative.is_empty() || relative.len() > 4096 || vault::session_generation() != generation
        {
            return Err("media resource is unavailable".into());
        }

        let now = std::time::Instant::now();
        let current_generation = vault::session_generation();
        let mut capabilities = self
            .capabilities
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        capabilities.retain(|_, capability| {
            let keep = capability.expires_at > now && capability.generation == current_generation;
            if !keep {
                capability.cancellation.cancel();
            }
            keep
        });
        if capabilities.len() >= MAX_LINUX_MEDIA_CAPABILITIES {
            return Err("too many active media previews".into());
        }

        use base64::Engine as _;
        use rand::RngCore;
        let capability = loop {
            let mut bytes = [0; 32];
            rand::rngs::OsRng
                .try_fill_bytes(&mut bytes)
                .map_err(|_| "could not create a secure media capability".to_string())?;
            let candidate = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
            if !capabilities.contains_key(&candidate) {
                break candidate;
            }
        };
        capabilities.insert(
            capability.clone(),
            LinuxMediaCapability {
                generation,
                relative: relative.to_string(),
                expires_at: now + LINUX_MEDIA_CAPABILITY_TTL,
                cancellation: tokio_util::sync::CancellationToken::new(),
            },
        );
        Ok(CatalogMediaUrl {
            url: format!("http://127.0.0.1:{}/{capability}", self.port),
            capability,
        })
    }

    fn resolve(
        &self,
        capability: &str,
    ) -> Option<(u64, String, tokio_util::sync::CancellationToken)> {
        if !self.available.load(std::sync::atomic::Ordering::Acquire)
            || self.shutdown.is_cancelled()
        {
            return None;
        }
        if capability.len() != 43
            || !capability
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        {
            return None;
        }
        let now = std::time::Instant::now();
        let current_generation = vault::session_generation();
        let mut capabilities = self
            .capabilities
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        capabilities.retain(|_, item| {
            let keep = item.expires_at > now && item.generation == current_generation;
            if !keep {
                item.cancellation.cancel();
            }
            keep
        });
        let item = capabilities.get_mut(capability)?;
        item.expires_at = now + LINUX_MEDIA_CAPABILITY_TTL;
        Some((
            item.generation,
            item.relative.clone(),
            item.cancellation.clone(),
        ))
    }

    fn revoke(&self, capability: &str) {
        if let Some(capability) = self
            .capabilities
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(capability)
        {
            capability.cancellation.cancel();
        }
    }

    fn revoke_all(&self) {
        let mut capabilities = self
            .capabilities
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for (_, capability) in capabilities.drain() {
            capability.cancellation.cancel();
        }
    }

    fn shutdown(&self) {
        self.mark_unavailable();
        let thread = self
            .server_thread
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(thread) = thread {
            if thread.thread().id() != std::thread::current().id() {
                let _ = thread.join();
            }
        }
    }

    fn mark_unavailable(&self) {
        self.available
            .store(false, std::sync::atomic::Ordering::Release);
        self.shutdown.cancel();
        self.revoke_all();
    }
}

#[cfg(target_os = "linux")]
const LINUX_MEDIA_STREAM_CHUNK_BYTES: u64 = 1024 * 1024;

#[cfg(target_os = "linux")]
type LinuxMediaBody = http_body_util::combinators::UnsyncBoxBody<bytes::Bytes, std::io::Error>;

#[cfg(target_os = "linux")]
type LinuxMediaResponse = hyper::Response<LinuxMediaBody>;

#[cfg(target_os = "linux")]
struct LinuxMediaStream {
    generation: u64,
    relative: String,
    next_position: u64,
    end: u64,
    size: u64,
    capability: String,
    cancellation: tokio_util::sync::CancellationToken,
    transport: std::sync::Arc<LinuxMediaTransport>,
    failed: bool,
}

#[cfg(target_os = "linux")]
struct LinuxAuthorizedMediaRequest {
    method: tauri::http::Method,
    range: Option<String>,
    generation: u64,
    relative: String,
    capability: String,
    cancellation: tokio_util::sync::CancellationToken,
}

#[cfg(target_os = "linux")]
fn linux_empty_body() -> LinuxMediaBody {
    use http_body_util::BodyExt as _;
    http_body_util::Empty::<bytes::Bytes>::new()
        .map_err(|never| -> std::io::Error { match never {} })
        .boxed_unsync()
}

#[cfg(target_os = "linux")]
fn linux_media_header(
    name: &str,
    value: &str,
) -> (hyper::header::HeaderName, hyper::header::HeaderValue) {
    (
        hyper::header::HeaderName::from_bytes(name.as_bytes())
            .unwrap_or_else(|_| unreachable!("static media header name must be valid")),
        hyper::header::HeaderValue::from_str(value)
            .unwrap_or_else(|_| unreachable!("media header value must be valid")),
    )
}

#[cfg(target_os = "linux")]
fn linux_media_response(
    status: hyper::StatusCode,
    headers: Vec<(hyper::header::HeaderName, hyper::header::HeaderValue)>,
    body: LinuxMediaBody,
) -> LinuxMediaResponse {
    let mut response = hyper::Response::new(body);
    *response.status_mut() = status;
    response.headers_mut().insert(
        hyper::header::CACHE_CONTROL,
        hyper::header::HeaderValue::from_static("no-store"),
    );
    for (name, value) in headers {
        response.headers_mut().insert(name, value);
    }
    response
}

#[cfg(target_os = "linux")]
fn linux_media_empty_response(
    status: hyper::StatusCode,
    mut headers: Vec<(hyper::header::HeaderName, hyper::header::HeaderValue)>,
) -> LinuxMediaResponse {
    headers.push(linux_media_header("Content-Length", "0"));
    linux_media_response(status, headers, linux_empty_body())
}

#[cfg(target_os = "linux")]
async fn linux_media_accept_loop(
    listener: tokio::net::TcpListener,
    transport: std::sync::Arc<LinuxMediaTransport>,
    shutdown: tokio_util::sync::CancellationToken,
) -> std::io::Result<()> {
    use tokio::task::JoinSet;

    let permits = std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_LINUX_MEDIA_CONNECTIONS));
    let mut connections = JoinSet::new();
    loop {
        let permit = tokio::select! {
            _ = shutdown.cancelled() => break,
            permit = std::sync::Arc::clone(&permits).acquire_owned() => {
                permit.map_err(|_| std::io::Error::other("media server is shutting down"))?
            }
        };
        let accepted = tokio::select! {
            _ = shutdown.cancelled() => {
                drop(permit);
                break;
            }
            accepted = listener.accept() => accepted,
        };
        let (stream, peer) = match accepted {
            Ok(accepted) => accepted,
            Err(error) => {
                drop(permit);
                return Err(error);
            }
        };
        if !peer.ip().is_loopback() {
            drop(permit);
            drop(stream);
            continue;
        }

        let transport = std::sync::Arc::clone(&transport);
        let shutdown = shutdown.clone();
        connections.spawn(async move {
            let _permit = permit;
            linux_media_connection(stream, peer, transport, shutdown).await;
        });
        while connections.try_join_next().is_some() {}
    }

    connections.abort_all();
    while connections.join_next().await.is_some() {}
    Ok(())
}

#[cfg(target_os = "linux")]
async fn linux_media_connection(
    stream: tokio::net::TcpStream,
    peer: std::net::SocketAddr,
    transport: std::sync::Arc<LinuxMediaTransport>,
    shutdown: tokio_util::sync::CancellationToken,
) {
    use hyper::service::service_fn;
    use hyper_util::rt::{TokioIo, TokioTimer};

    let io = TokioIo::new(LinuxMediaIdleTimeoutIo::new(
        stream,
        transport.write_idle_timeout,
    ));
    let expected_host = format!("127.0.0.1:{}", transport.port);
    let (cancel_sender, cancel_receiver) = tokio::sync::oneshot::channel();
    let cancel_sender = std::sync::Arc::new(std::sync::Mutex::new(Some(cancel_sender)));
    let service_transport = std::sync::Arc::clone(&transport);
    let service_cancel_sender = std::sync::Arc::clone(&cancel_sender);
    let service = service_fn(move |request| {
        let parsed = service_transport.authorize_request(request, peer, &expected_host);
        let service_transport = std::sync::Arc::clone(&service_transport);
        let service_cancel_sender = std::sync::Arc::clone(&service_cancel_sender);
        async move {
            let (response, cancellation) = match parsed {
                Ok(parsed) => service_transport.respond(parsed).await,
                Err(response) => (response, None),
            };
            if let Some(cancellation) = cancellation {
                if let Some(sender) = service_cancel_sender
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .take()
                {
                    let _ = sender.send(cancellation);
                }
            }
            Ok::<_, std::convert::Infallible>(response)
        }
    });

    let mut builder = hyper::server::conn::http1::Builder::new();
    builder
        .keep_alive(false)
        .max_headers(MAX_LINUX_MEDIA_HEADERS)
        .max_buf_size(MAX_LINUX_MEDIA_HEADER_BYTES)
        .timer(TokioTimer::new())
        .header_read_timeout(Some(LINUX_MEDIA_HEADER_TIMEOUT));
    let connection = builder.serve_connection(io, service);
    tokio::pin!(connection);
    let capability_cancelled = async move {
        match cancel_receiver.await {
            Ok(cancellation) => cancellation.cancelled().await,
            Err(_) => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(capability_cancelled);

    tokio::select! {
        _ = shutdown.cancelled() => {}
        _ = &mut capability_cancelled => {}
        _ = &mut connection => {}
    }
}

#[cfg(target_os = "linux")]
struct LinuxMediaIdleTimeoutIo {
    stream: tokio::net::TcpStream,
    write_idle_timeout: std::time::Duration,
    read_deadline: std::pin::Pin<Box<tokio::time::Sleep>>,
    write_deadline: std::pin::Pin<Box<tokio::time::Sleep>>,
}

#[cfg(target_os = "linux")]
impl LinuxMediaIdleTimeoutIo {
    fn new(stream: tokio::net::TcpStream, write_idle_timeout: std::time::Duration) -> Self {
        Self {
            stream,
            write_idle_timeout,
            read_deadline: Box::pin(tokio::time::sleep(LINUX_MEDIA_IO_IDLE_TIMEOUT)),
            write_deadline: Box::pin(tokio::time::sleep(write_idle_timeout)),
        }
    }

    fn reset_read_deadline(&mut self) {
        self.read_deadline
            .as_mut()
            .reset(tokio::time::Instant::now() + LINUX_MEDIA_IO_IDLE_TIMEOUT);
    }

    fn reset_write_deadline(&mut self) {
        self.write_deadline
            .as_mut()
            .reset(tokio::time::Instant::now() + self.write_idle_timeout);
    }
}

#[cfg(target_os = "linux")]
impl tokio::io::AsyncRead for LinuxMediaIdleTimeoutIo {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
        buffer: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        use std::future::Future as _;

        let this = self.get_mut();
        if this.read_deadline.as_mut().poll(context).is_ready() {
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "media request read timed out",
            )));
        }
        let before = buffer.filled().len();
        match std::pin::Pin::new(&mut this.stream).poll_read(context, buffer) {
            std::task::Poll::Ready(Ok(())) => {
                if buffer.filled().len() > before {
                    this.reset_read_deadline();
                }
                std::task::Poll::Ready(Ok(()))
            }
            other => other,
        }
    }
}

#[cfg(target_os = "linux")]
impl tokio::io::AsyncWrite for LinuxMediaIdleTimeoutIo {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
        buffer: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        use std::future::Future as _;

        let this = self.get_mut();
        if this.write_deadline.as_mut().poll(context).is_ready() {
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "media response write timed out",
            )));
        }
        match std::pin::Pin::new(&mut this.stream).poll_write(context, buffer) {
            std::task::Poll::Ready(Ok(written)) => {
                if written > 0 {
                    this.reset_write_deadline();
                }
                std::task::Poll::Ready(Ok(written))
            }
            other => other,
        }
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        use std::future::Future as _;

        let this = self.get_mut();
        if this.write_deadline.as_mut().poll(context).is_ready() {
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "media response flush timed out",
            )));
        }
        std::pin::Pin::new(&mut this.stream).poll_flush(context)
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        use std::future::Future as _;

        let this = self.get_mut();
        if this.write_deadline.as_mut().poll(context).is_ready() {
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "media response shutdown timed out",
            )));
        }
        std::pin::Pin::new(&mut this.stream).poll_shutdown(context)
    }
}

#[cfg(target_os = "linux")]
impl LinuxMediaTransport {
    fn authorize_request(
        self: &std::sync::Arc<Self>,
        request: hyper::Request<hyper::body::Incoming>,
        peer: std::net::SocketAddr,
        expected_host: &str,
    ) -> Result<LinuxAuthorizedMediaRequest, LinuxMediaResponse> {
        let not_found = || linux_media_empty_response(hyper::StatusCode::NOT_FOUND, Vec::new());
        let uri = request.uri();
        let Some(capability) = uri.path().strip_prefix('/') else {
            return Err(not_found());
        };
        if uri.query().is_some()
            || capability.contains('/')
            || capability.contains('?')
            || capability.contains('#')
            || capability.is_empty()
        {
            return Err(not_found());
        }
        let hosts = request.headers().get_all(hyper::header::HOST);
        if hosts.iter().count() != 1
            || hosts.iter().next().and_then(|host| host.to_str().ok()) != Some(expected_host)
            || !peer.ip().is_loopback()
        {
            return Err(not_found());
        }

        let method = match *request.method() {
            hyper::Method::GET => tauri::http::Method::GET,
            hyper::Method::HEAD => tauri::http::Method::HEAD,
            _ => return Err(not_found()),
        };
        if request
            .headers()
            .get(hyper::header::CONTENT_LENGTH)
            .is_some_and(|length| length.as_bytes() != b"0")
            || request
                .headers()
                .contains_key(hyper::header::TRANSFER_ENCODING)
        {
            return Err(not_found());
        }
        let ranges = request.headers().get_all(hyper::header::RANGE);
        let range_values = ranges.iter().collect::<Vec<_>>();
        if range_values.len() > 1 {
            return Err(not_found());
        }
        let Some((generation, relative, cancellation)) = self.resolve(capability) else {
            return Err(not_found());
        };
        let range = match range_values.first() {
            Some(value) => match value.to_str() {
                Ok(value) => Some(value.to_owned()),
                Err(_) => {
                    return Err(linux_media_empty_response(
                        hyper::StatusCode::RANGE_NOT_SATISFIABLE,
                        Vec::new(),
                    ));
                }
            },
            None => None,
        };
        Ok(LinuxAuthorizedMediaRequest {
            method,
            range,
            generation,
            relative,
            capability: capability.to_owned(),
            cancellation,
        })
    }

    async fn respond(
        self: &std::sync::Arc<Self>,
        request: LinuxAuthorizedMediaRequest,
    ) -> (
        LinuxMediaResponse,
        Option<tokio_util::sync::CancellationToken>,
    ) {
        let generation = request.generation;
        let relative = request.relative.clone();
        let info = tokio::select! {
            _ = request.cancellation.cancelled() => {
                return (
                    linux_media_empty_response(hyper::StatusCode::NOT_FOUND, Vec::new()),
                    None,
                );
            }
            info = linux_catalog_media_info(generation, relative.clone()) => info,
        };
        if info.generation != generation
            || info.status != vault::VaultMediaReadStatus::Ready
            || vault::session_generation() != generation
        {
            self.revoke(&request.capability);
            return (
                linux_media_empty_response(hyper::StatusCode::NOT_FOUND, Vec::new()),
                None,
            );
        }
        let Some((active_generation, active_relative, active_cancellation)) =
            self.resolve(&request.capability)
        else {
            self.revoke(&request.capability);
            return (
                linux_media_empty_response(hyper::StatusCode::NOT_FOUND, Vec::new()),
                None,
            );
        };
        if active_generation != generation
            || active_relative != relative
            || active_cancellation.is_cancelled()
            || request.cancellation.is_cancelled()
        {
            self.revoke(&request.capability);
            return (
                linux_media_empty_response(hyper::StatusCode::NOT_FOUND, Vec::new()),
                None,
            );
        }
        let size = info.size.unwrap_or_default();
        let cancellation = request.cancellation.clone();
        let response = linux_catalog_media_response(
            request.method,
            request.range.as_deref(),
            size,
            generation,
            &relative,
            &request.capability,
            request.cancellation,
            std::sync::Arc::clone(self),
        );
        (response, Some(cancellation))
    }
}

#[cfg(target_os = "linux")]
async fn linux_media_stream_frame(
    mut stream: LinuxMediaStream,
) -> Option<(
    Result<hyper::body::Frame<bytes::Bytes>, std::io::Error>,
    LinuxMediaStream,
)> {
    if stream.failed || stream.next_position > stream.end {
        return None;
    }
    let Some((generation, relative, cancellation)) = stream.transport.resolve(&stream.capability)
    else {
        stream.failed = true;
        return Some((
            Err(std::io::Error::other(
                "media capability was revoked during streaming",
            )),
            stream,
        ));
    };
    if generation != stream.generation || relative != stream.relative {
        stream.failed = true;
        stream.transport.revoke(&stream.capability);
        return Some((
            Err(std::io::Error::other(
                "media capability no longer matches the stream",
            )),
            stream,
        ));
    }

    let start = stream.next_position;
    let end = start
        .saturating_add(LINUX_MEDIA_STREAM_CHUNK_BYTES - 1)
        .min(stream.end);
    let expected_length = (end - start + 1) as usize;
    let read_relative = relative.clone();
    let read = tokio::select! {
        _ = cancellation.cancelled() => {
            stream.failed = true;
            return Some((
                Err(std::io::Error::other("media capability was revoked during streaming")),
                stream,
            ));
        }
        read = linux_media_blocking(move || {
            let snapshot = vault::catalog_media_snapshot(generation)?;
            vault::read_catalog_media_range_from_snapshot(
                &snapshot,
                generation,
                &read_relative,
                start,
                end,
            )
        }) => read,
    };
    let still_active = stream.transport.resolve(&stream.capability);
    match (read, still_active) {
        (
            Ok(Ok((actual_size, data))),
            Some((active_generation, active_relative, active_cancellation)),
        ) if actual_size == stream.size
            && data.len() == expected_length
            && active_generation == stream.generation
            && active_relative == stream.relative
            && !active_cancellation.is_cancelled()
            && !stream.cancellation.is_cancelled() =>
        {
            stream.next_position = end.saturating_add(1);
            Some((
                Ok(hyper::body::Frame::data(bytes::Bytes::from(data))),
                stream,
            ))
        }
        (Err(error), _) => {
            stream.failed = true;
            stream.transport.revoke(&stream.capability);
            Some((Err(std::io::Error::other(error)), stream))
        }
        (Ok(Err(status)), _) => {
            stream.failed = true;
            stream.transport.revoke(&stream.capability);
            Some((
                Err(std::io::Error::other(format!(
                    "catalog media read failed: {status:?}"
                ))),
                stream,
            ))
        }
        _ => {
            stream.failed = true;
            stream.transport.revoke(&stream.capability);
            Some((
                Err(std::io::Error::other(
                    "catalogued media changed during streaming",
                )),
                stream,
            ))
        }
    }
}

#[cfg(target_os = "linux")]
fn linux_media_range(header: Option<&str>, size: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(header) = header else {
        return Ok(None);
    };
    let Some(value) = header.strip_prefix("bytes=") else {
        return Err(());
    };
    if value.contains(',') || size == 0 {
        return Err(());
    }
    let Some((start, requested_end)) = value.split_once('-') else {
        return Err(());
    };
    if start.is_empty() {
        let suffix = requested_end.parse::<u64>().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let length = suffix.min(size).min(MAX_MEDIA_RANGE_BYTES);
        return Ok(Some((size - length, size - 1)));
    }
    let start = start.parse::<u64>().map_err(|_| ())?;
    if start >= size {
        return Err(());
    }
    if requested_end.is_empty() {
        return Ok(Some((start, size - 1)));
    }
    let requested_end = requested_end.parse::<u64>().map_err(|_| ())?;
    if requested_end < start {
        return Err(());
    }
    Ok(Some((
        start,
        requested_end
            .min(size - 1)
            .min(start.saturating_add(MAX_MEDIA_RANGE_BYTES - 1)),
    )))
}

#[cfg(target_os = "linux")]
fn linux_catalog_media_response(
    method: tauri::http::Method,
    range: Option<&str>,
    size: u64,
    generation: u64,
    relative: &str,
    capability: &str,
    cancellation: tokio_util::sync::CancellationToken,
    transport: std::sync::Arc<LinuxMediaTransport>,
) -> LinuxMediaResponse {
    let range = match linux_media_range(range, size) {
        Ok(range) => range,
        Err(()) => {
            return linux_media_empty_response(
                hyper::StatusCode::RANGE_NOT_SATISFIABLE,
                vec![
                    linux_media_header("Accept-Ranges", "bytes"),
                    linux_media_header("Content-Range", &format!("bytes */{size}")),
                ],
            );
        }
    };
    let (start, end, status) = match range {
        Some((start, end)) => (start, end, hyper::StatusCode::PARTIAL_CONTENT),
        None => (0, size.saturating_sub(1), hyper::StatusCode::OK),
    };
    let content_length = if size == 0 { 0 } else { end - start + 1 };
    let mime = mime_guess::from_path(relative)
        .first_or_octet_stream()
        .to_string();
    let mut headers = vec![
        linux_media_header("Content-Type", &mime),
        linux_media_header("Accept-Ranges", "bytes"),
        linux_media_header("Content-Length", &content_length.to_string()),
        linux_media_header("X-Content-Type-Options", "nosniff"),
    ];
    if status == hyper::StatusCode::PARTIAL_CONTENT {
        headers.push(linux_media_header(
            "Content-Range",
            &format!("bytes {start}-{end}/{size}"),
        ));
    }
    let body = if method == tauri::http::Method::HEAD || content_length == 0 {
        linux_empty_body()
    } else {
        use http_body_util::BodyExt as _;
        let frames = futures_util::stream::unfold(
            LinuxMediaStream {
                generation,
                relative: relative.to_string(),
                next_position: start,
                end,
                size,
                capability: capability.to_string(),
                cancellation,
                transport,
                failed: false,
            },
            linux_media_stream_frame,
        );
        http_body_util::StreamBody::new(frames).boxed_unsync()
    };
    linux_media_response(status, headers, body)
}

#[cfg(target_os = "linux")]
async fn linux_media_url(generation: u64, relative: String) -> Res<CatalogMediaUrl> {
    if relative.is_empty() || relative.len() > 4096 {
        return Err("media resource is unavailable".into());
    }
    let info = linux_catalog_media_info(generation, relative.clone()).await;
    if info.generation != generation
        || vault::session_generation() != generation
        || info.status != vault::VaultMediaReadStatus::Ready
    {
        return Err("media resource is unavailable".into());
    }

    let state = LINUX_MEDIA_TRANSPORT.get_or_init(|| std::sync::Mutex::new(None));
    let mut state = state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(transport) = state.as_ref() {
        if transport
            .available
            .load(std::sync::atomic::Ordering::Acquire)
            && !transport.shutdown.is_cancelled()
        {
            return transport.issue(generation, &relative);
        }
    }
    if let Some(transport) = state.take() {
        transport.shutdown();
    }

    let transport = LinuxMediaTransport::start()
        .map_err(|error| format!("could not start local media transport: {error}"))?;
    match transport.issue(generation, &relative) {
        Ok(url) => {
            *state = Some(transport);
            Ok(url)
        }
        Err(error) => {
            drop(state);
            transport.shutdown();
            Err(error)
        }
    }
}

#[cfg(target_os = "linux")]
fn revoke_linux_media_capabilities() {
    if let Some(state) = LINUX_MEDIA_TRANSPORT.get() {
        let transport = state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(transport) = transport {
            transport.shutdown();
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn revoke_linux_media_capabilities() {}

fn serve_file(request: &tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    let raw_path = request.uri().path().trim_start_matches('/');
    let Some((kind, rest)) = raw_path.split_once('/') else {
        return not_found();
    };
    let Ok(relative) = percent_encoding::percent_decode_str(rest).decode_utf8() else {
        return not_found();
    };
    let generation = match media_generation(request.uri().query()) {
        Ok(generation) => generation,
        Err(()) => return not_found(),
    };
    if let Some(generation) = generation {
        if kind != "vault" {
            return not_found();
        }
        return catalog_media_response(request, generation, &relative);
    }
    let file = match kind {
        "vault" => vault::file_path(&relative),
        "local" => local_media_path(&relative),
        _ => None,
    };
    let Some(file) = file.filter(|file| file.is_file()) else {
        return not_found();
    };
    let Ok(info) = std::fs::metadata(&file) else {
        return not_found();
    };
    if info.len() > vault::MAX_FILE_BYTES {
        return not_found();
    }
    let size = info.len();
    let mime = mime_guess::from_path(&file)
        .first_or_octet_stream()
        .to_string();
    let mut builder = tauri::http::Response::builder()
        .header("Content-Type", &mime)
        .header("Accept-Ranges", "bytes")
        .header("X-Content-Type-Options", "nosniff")
        .header("Access-Control-Allow-Origin", "*")
        .header("Content-Length", size.to_string());
    // svg images can carry scripts, they are only ever shown as images, pdfs open in the built in viewer
    if mime != "application/pdf" {
        builder = builder.header(
            "Content-Security-Policy",
            "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
        );
    }
    // sound and video ask for a part at a time, so long files start at once and can be skipped through
    let is_media = matches!(
        file.extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "mp3"
            | "m4a"
            | "wav"
            | "ogg"
            | "oga"
            | "flac"
            | "aac"
            | "opus"
            | "weba"
            | "mp4"
            | "m4v"
            | "webm"
            | "mov"
            | "ogv"
            | "mkv"
    );
    let range_header = request
        .headers()
        .get("range")
        .and_then(|value| value.to_str().ok());
    if request.method() == tauri::http::Method::HEAD && range_header.is_none() {
        return builder
            .status(200)
            .body(Vec::new())
            .unwrap_or_else(|_| not_found());
    }
    let range = match requested_byte_range(range_header, size) {
        Ok(range) => range,
        Err(()) => return range_not_satisfiable(size),
    };
    if let Some((start, end)) = range {
        use std::io::{Read, Seek, SeekFrom};
        builder = builder
            .status(206)
            .header("Content-Range", format!("bytes {start}-{end}/{size}"))
            .header("Content-Length", (end - start + 1).to_string());
        if request.method() == tauri::http::Method::HEAD {
            return builder.body(Vec::new()).unwrap_or_else(|_| not_found());
        }
        let mut data = vec![0u8; (end - start + 1) as usize];
        let read = std::fs::File::open(&file).and_then(|mut handle| {
            handle
                .seek(SeekFrom::Start(start))
                .and_then(|_| handle.read_exact(&mut data))
        });
        if read.is_err() {
            return not_found();
        }
        return builder.body(data).unwrap_or_else(|_| not_found());
    }
    if request.method() == tauri::http::Method::HEAD {
        return builder
            .status(200)
            .body(Vec::new())
            .unwrap_or_else(|_| not_found());
    }
    if is_media && size > MAX_MEDIA_RANGE_BYTES {
        return range_not_satisfiable(size);
    }
    match std::fs::read(&file) {
        Ok(data) => builder
            .status(200)
            .body(data)
            .unwrap_or_else(|_| not_found()),
        Err(_) => not_found(),
    }
}

// ---- the window

fn info_script() -> String {
    let version = if cfg!(feature = "candidate") {
        format!("{} (candidate)", env!("CARGO_PKG_VERSION"))
    } else {
        env!("CARGO_PKG_VERSION").to_string()
    };
    let info = json!({
        "version": version,
        "dataPath": paths::data_dir().to_string_lossy(),
        "platform": platform(),
        "capturesWindow": native::CAPTURES,
    });
    format!("Object.defineProperty(window, '__MORROW_INFO__', {{ value: Object.freeze({info}) }});")
}

fn create_window<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let handle = app.clone();
    let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title(if cfg!(feature = "candidate") {
            "Morrow Candidate"
        } else {
            "Morrow"
        })
        .inner_size(1280.0, 820.0)
        .min_inner_size(520.0, 420.0)
        .visible(false)
        .initialization_script(info_script())
        .disable_drag_drop_handler()
        // links to the web open in the browser, the window only ever shows morrow itself. the web view also
        // asks here for the frames of websites shown in a page, those the page asked for are let through
        .on_navigation(move |url| {
            let internal = matches!(url.scheme(), "tauri" | "morrow-file")
                || url
                    .host_str()
                    .is_some_and(|host| host.ends_with(".localhost") || host == "localhost");
            if !internal && framed(url.as_str()) {
                return true;
            }
            if !internal && is_web_url(url.as_str()) {
                let _ = handle.opener().open_url(url.as_str(), None::<&str>);
            }
            internal
        });
    #[cfg(desktop)]
    let builder = builder.decorations(cfg!(target_os = "macos"));
    #[cfg(windows)]
    let builder = builder.additional_browser_args(&native::browser_args());
    #[cfg(windows)]
    if let Ok(profile) = app.path().app_local_data_dir() {
        native::prepare_spelling(&profile);
    }
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(16.0, 21.0));
    let window = builder.build()?;
    let dark = matches!(window.theme(), Ok(tauri::Theme::Dark));
    let _ = window.set_background_color(Some(if dark { DARK } else { LIGHT }));
    native::setup_webview(&window);
    // the window shows at once in the colour of the app rather than after the page's first paint, so opening
    // morrow never looks like nothing happened
    if !(cfg!(debug_assertions) && std::env::var("MORROW_HIDDEN").as_deref() == Ok("1")) {
        // started with the computer and asked to stay out of the way, it waits in the taskbar
        #[cfg(desktop)]
        if background::launched_at_login() && background::read().start_minimized {
            let _ = window.minimize();
        }
        window.show()?;
    }
    let closing = app.clone();
    window.on_window_event(move |event| {
        // the interface writes pending edits and a backup before the close-ready signal; a failed
        // defaulted-row save vetoes only this attempt and keeps the normal timeout fallback intact
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            if READY_TO_CLOSE.load(Ordering::SeqCst) {
                revoke_linux_media_capabilities();
                vault::close();
                revoke_linux_media_capabilities();
                return;
            }
            api.prevent_close();
            let attempt = CLOSE_REQUEST_SEQUENCE.fetch_add(1, Ordering::SeqCst) + 1;
            to_window(&closing, "morrow:prepare-to-close", attempt);
            let later = closing.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                if CLOSE_REQUEST_SEQUENCE.load(Ordering::SeqCst) != attempt
                    || CLOSE_VETO_SEQUENCE.load(Ordering::SeqCst) == attempt
                    || READY_TO_CLOSE.load(Ordering::SeqCst)
                {
                    return;
                }
                READY_TO_CLOSE.store(true, Ordering::SeqCst);
                if let Some(window) = main_window(&later) {
                    let _ = window.close();
                }
            });
        }
    });
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
                bring_forward(app)
            }))
            .plugin(
                tauri_plugin_window_state::Builder::default()
                    .with_state_flags(
                        tauri_plugin_window_state::StateFlags::all()
                            - tauri_plugin_window_state::StateFlags::VISIBLE,
                    )
                    .with_denylist(&["capture"])
                    .build(),
            );
    }
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .register_asynchronous_uri_scheme_protocol(FILE_SCHEME, |context, request, responder| {
            // Copy the untrusted caller identity before leaving Tauri's callback. The allowlist
            // check happens before `serve_file` can resolve a vault path or read any bytes.
            let webview_label = context.webview_label().to_string();
            std::thread::spawn(move || {
                responder.respond(file_protocol_response_for_webview(
                    &webview_label,
                    &request,
                    serve_file,
                ))
            });
        })
        .setup(|app| {
            paths::init_data_dir(app.path().app_config_dir().ok());
            // Mobile and candidate builds keep newly-created vaults in this app's own storage.
            // Candidate builds must never default to the user's shared Documents/Morrow folder.
            #[cfg(feature = "candidate")]
            {
                let app_data_dir = app.path().app_data_dir()?;
                paths::set_documents_dir(Some(paths::candidate_documents_dir(&app_data_dir)));
            }
            #[cfg(all(mobile, not(feature = "candidate")))]
            paths::set_documents_dir(app.path().app_data_dir().ok().map(|dir| dir.join("Vaults")));
            #[cfg(target_os = "android")]
            {
                app.handle().plugin(device::init())?;
                // a phone calls itself localhost, its own name is what the other computer should show
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(name) = device::name(&handle).await {
                        sync::set_default_name(&name);
                    }
                    // sync turned on before android asked about the local network asks now
                    if sync::status()["enabled"].as_bool() == Some(true) {
                        allow_local_network(&handle).await;
                    }
                });
            }
            let handle = app.handle().clone();
            sync::init(move |event| to_window(&handle, "sync:event", event));
            #[cfg(desktop)]
            {
                use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
                // quick capture from any app: a small box for a note comes up over whatever is open, the main
                // window stays where it is
                let shortcuts = tauri_plugin_global_shortcut::Builder::new()
                    .with_handler(|app, _shortcut, event| {
                        if event.state == ShortcutState::Pressed {
                            // made off the event loop, which the new window needs free
                            let app = app.clone();
                            tauri::async_runtime::spawn(async move { open_capture(&app) });
                        }
                    })
                    .build();
                app.handle().plugin(shortcuts)?;
                if background::read().quick_capture {
                    let _ = app.global_shortcut().register(background::CAPTURE_SHORTCUT);
                }
                app.handle().plugin(tauri_plugin_autostart::init(
                    tauri_plugin_autostart::MacosLauncher::LaunchAgent,
                    Some(vec![background::AUTOSTART_ARG]),
                ))?;
            }
            create_window(app.handle())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            browser_tabs::browser_tab_open,
            browser_tabs::browser_tab_navigate,
            browser_tabs::browser_tab_show,
            browser_tabs::browser_tab_hide,
            browser_tabs::browser_tab_back,
            browser_tabs::browser_tab_forward,
            browser_tabs::browser_tab_reload,
            browser_tabs::browser_tab_close,
            browser_tabs::browser_tab_clear_data,
            close_ready,
            set_theme,
            set_zoom,
            spell_languages,
            set_spell_languages,
            spell_check,
            spell_suggest,
            spell_add,
            open_external,
            copy_text,
            copy_rich,
            clipboard_files,
            read_clipboard_file,
            read_pasted_picture,
            fetch_calendar,
            fetch_image,
            fetch_page_head,
            allow_frame,
            capture_submit,
            capture_open,
            capture_hide,
            background_settings,
            set_background_settings,
            show_data_folder,
            show_backups,
            write_backup,
            notify,
            save_file,
            export_pdf,
            export_png,
            vault_state,
            vault_choose,
            vault_cloud,
            vault_copy_into,
            vault_create_default,
            vault_select,
            vault_forget,
            vault_reorder,
            take_shared,
            read_shared_file,
            vault_open,
            vault_close,
            vault_scan,
            vault_apply,
            vault_read_text,
            vault_read_bytes,
            vault_create_file,
            vault_replace_file,
            vault_exists,
            vault_list,
            vault_files_page,
            vault_rename_catalog_file,
            vault_catalog_read_image,
            vault_catalog_read_pdf,
            vault_catalog_media_info,
            vault_catalog_media_url,
            vault_revoke_catalog_media_url,
            vault_catalog_file_action,
            vault_open_applications,
            vault_open_file,
            vault_reveal,
            vault_open_link,
            vault_copy_image,
            vault_manifest,
            vault_identity,
            vault_rename,
            vault_read_synced,
            vault_write_synced,
            vault_prepare_copy,
            vault_sync_base,
            vault_save_sync_base,
            sync_status,
            sync_enable,
            sync_name,
            sync_start_pairing,
            sync_stop_pairing,
            sync_pair,
            sync_forget,
            sync_request,
            sync_mark,
            update_check,
            update_install,
            ai_settings,
            ai_configure,
            ai_models,
            ai_turn,
            ai_cancel,
            mcp_launch,
            mcp_set_enabled,
            mcp_is_enabled,
            acp_settings,
            acp_configure,
            acp_detect_node,
            acp_pick_directory,
            acp_start_session,
            acp_load_session,
            acp_close_session,
            acp_prompt,
            acp_cancel,
            acp_set_mode,
            acp_set_model,
            acp_respond_permission,
        ])
        .build(tauri::generate_context!())
        .expect("Morrow could not start")
        .run(|_app, event| {
            if let tauri::RunEvent::Exit = event {
                #[cfg(desktop)]
                acp::kill_all();
                sync::close();
                revoke_linux_media_capabilities();
                vault::close();
                revoke_linux_media_capabilities();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn external_http_links_are_bounded_and_have_no_embedded_credentials() {
        assert!(is_web_url("http://127.0.0.1:58080/fixture.html"));
        assert!(is_web_url("https://example.test/path"));
        assert!(!is_web_url("https://user:pass@example.test/path"));
        assert!(!is_web_url("file:///synthetic/path"));
        assert!(!is_web_url("javascript:alert(1)"));
        assert!(!is_web_url(&format!("https://{}.test/", "a".repeat(8_200))));
    }

    #[test]
    fn file_protocol_authorizes_main_before_resolving_or_reading() {
        let request = tauri::http::Request::builder()
            .uri("morrow-file://localhost/vault/fixture.md")
            .body(Vec::new())
            .unwrap();
        let served = Cell::new(false);
        let denied = file_protocol_response_for_webview(
            "morrow-web-00000000-0000-4000-8000-000000000000",
            &request,
            |_| {
                served.set(true);
                tauri::http::Response::builder()
                    .status(200)
                    .body(b"synthetic fixture".to_vec())
                    .unwrap()
            },
        );
        assert_eq!(denied.status(), 404);
        assert!(
            !served.get(),
            "unauthorized labels must not call the resolver"
        );
        assert!(!file_protocol_webview_allowed("capture"));

        let allowed = file_protocol_response_for_webview("main", &request, |_| {
            served.set(true);
            tauri::http::Response::builder()
                .status(200)
                .body(b"synthetic fixture".to_vec())
                .unwrap()
        });
        assert_eq!(allowed.status(), 200);
        assert_eq!(allowed.body(), b"synthetic fixture");
        assert!(served.get());
    }

    #[test]
    fn capabilities_exclude_dynamic_remote_webviews() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let webviews = config["webviews"].as_array().unwrap();
        assert_eq!(webviews.len(), 2);
        assert!(webviews.iter().any(|label| label == "main"));
        assert!(webviews.iter().any(|label| label == "capture"));
        assert!(config.get("remote").is_none());
        assert!(!webviews.iter().any(|label| {
            label
                .as_str()
                .is_some_and(|value| value.starts_with("morrow-web-"))
        }));
    }

    #[test]
    fn serves_local_media_in_parts() {
        let dir = std::env::temp_dir().join(format!("morrow-serve-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("clip.mp4");
        std::fs::write(&file, (0u8..=255).collect::<Vec<_>>()).unwrap();
        // the way the interface writes a path into an address: forward slashes on every system, C:/folder
        // on windows, and no slash at the start
        let address = |file: &Path| {
            file.to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
                .to_string()
        };
        let path = address(&file);
        let make_request = |method: tauri::http::Method, range: Option<&str>| {
            let mut builder = tauri::http::Request::builder()
                .method(method)
                .uri(format!("morrow-file://localhost/local/{path}"));
            if let Some(range) = range {
                builder = builder.header("range", range);
            }
            serve_file(&builder.body(Vec::new()).unwrap())
        };
        let request = |range: Option<&str>| make_request(tauri::http::Method::GET, range);
        let whole = request(None);
        assert_eq!(whole.status(), 200);
        assert_eq!(whole.body().len(), 256);
        assert_eq!(whole.headers()["content-type"], "video/mp4");
        let head = make_request(tauri::http::Method::HEAD, None);
        assert_eq!(head.status(), 200);
        assert_eq!(head.body().len(), 0);
        assert_eq!(head.headers()["content-length"], "256");
        let part = request(Some("bytes=10-19"));
        assert_eq!(part.status(), 206);
        assert_eq!(part.body(), &(10u8..20).collect::<Vec<_>>());
        assert_eq!(part.headers()["content-range"], "bytes 10-19/256");
        let open_ended = request(Some("bytes=250-"));
        assert_eq!(open_ended.body().len(), 6);
        let suffix = request(Some("bytes=-10"));
        assert_eq!(suffix.status(), 206);
        assert_eq!(suffix.body(), &(246u8..=255).collect::<Vec<_>>());
        let head_range = make_request(tauri::http::Method::HEAD, Some("bytes=10-19"));
        assert_eq!(head_range.status(), 206);
        assert_eq!(head_range.body().len(), 0);
        assert_eq!(head_range.headers()["content-range"], "bytes 10-19/256");
        let invalid_range = request(Some("bytes=256-"));
        assert_eq!(invalid_range.status(), 416);
        assert_eq!(invalid_range.headers()["content-range"], "bytes */256");
        let large = dir.join("long.mp4");
        let large_file = std::fs::File::create(&large).unwrap();
        large_file.set_len(MAX_MEDIA_RANGE_BYTES + 1).unwrap();
        drop(large_file);
        let large_path = address(&large);
        let large_request = |range: Option<&str>| {
            let mut builder = tauri::http::Request::builder()
                .uri(format!("morrow-file://localhost/local/{large_path}"));
            if let Some(range) = range {
                builder = builder.header("range", range);
            }
            serve_file(&builder.body(Vec::new()).unwrap())
        };
        assert_eq!(large_request(None).status(), 416);
        let large_part = large_request(Some("bytes=0-"));
        assert_eq!(large_part.status(), 206);
        assert_eq!(large_part.body().len() as u64, MAX_MEDIA_RANGE_BYTES);
        // only media is served from outside the vault
        let text = dir.join("secret.txt");
        std::fs::write(&text, "no").unwrap();
        let other = tauri::http::Request::builder()
            .uri(format!("morrow-file://localhost/local/{}", address(&text)))
            .body(Vec::new())
            .unwrap();
        assert_eq!(serve_file(&other).status(), 404);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn media_url_generation_query_is_exact_and_required_when_present() {
        assert_eq!(media_generation(None), Ok(None));
        assert_eq!(media_generation(Some("generation=42")), Ok(Some(42)));
        assert!(media_generation(Some("generation=42&other=1")).is_err());
        assert!(media_generation(Some("origin=42")).is_err());
        assert!(media_generation(Some("generation=not-a-number")).is_err());
    }
}
