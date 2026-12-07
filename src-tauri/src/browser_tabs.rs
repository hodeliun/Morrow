use serde::{Deserialize, Serialize};
#[cfg(desktop)]
use tauri::Manager;
use tauri::{AppHandle, Runtime, Webview};

type Res<T> = Result<T, String>;

#[cfg(any(test, target_os = "windows", target_os = "linux"))]
const WEB_PROFILE_DIR: &str = "morrow-isolated-web-profile-v1";
#[cfg(target_os = "macos")]
const MAC_WEB_PROFILE_ID: [u8; 16] = *b"MorrowWebProfile";
#[cfg(any(desktop, test))]
const VITE_DEV_PORT: u16 = 5173;

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl BrowserBounds {
    fn validate(self) -> Res<Self> {
        let values = [self.x, self.y, self.width, self.height];
        if values.iter().any(|value| !value.is_finite())
            || self.x < 0.0
            || self.y < 0.0
            || self.width < 0.0
            || self.height < 0.0
            || self.x > 30_000.0
            || self.y > 30_000.0
            || self.width > 30_000.0
            || self.height > 30_000.0
        {
            return Err("Invalid browser tab bounds".into());
        }
        Ok(self)
    }

    fn visible(self) -> bool {
        self.width > 0.0 && self.height > 0.0
    }
}

#[cfg(desktop)]
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserTabEvent {
    tab_id: String,
    url: Option<String>,
    title: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabOpenResult {
    url: String,
}

fn is_web_tab_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && [8, 13, 18, 23]
            .iter()
            .all(|position| bytes[*position] == b'-')
        && bytes.iter().enumerate().all(|(position, byte)| {
            if [8, 13, 18, 23].contains(&position) {
                true
            } else {
                byte.is_ascii_digit() || (b'a'..=b'f').contains(byte)
            }
        })
        && bytes[14] == b'4'
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b')
}

#[cfg(any(desktop, test))]
fn looks_like_host_port(value: &str) -> bool {
    let authority = value.split(['/', '?', '#']).next().unwrap_or_default();
    let Some((host, port)) = authority.rsplit_once(':') else {
        return false;
    };
    !host.is_empty()
        && !host.contains(':')
        && !port.is_empty()
        && port.len() <= 5
        && port.bytes().all(|byte| byte.is_ascii_digit())
}

/// Validates without performing a request. Google descriptors always map to the canonical Docs host.
#[cfg(any(desktop, test))]
fn normalize_browser_address(input: &str) -> Res<url::Url> {
    let value = input.trim();
    if value.is_empty() || value.len() > 8_192 {
        return Err("Enter a valid HTTP or HTTPS address".into());
    }

    let lower = value.to_ascii_lowercase();
    if lower.starts_with("gdoc:") || lower.starts_with("gsheet:") {
        let kind = if lower.starts_with("gdoc:") {
            "document"
        } else {
            "spreadsheets"
        };
        let offset = if kind == "document" { 5 } else { 7 };
        let raw_id = &value[offset..];
        let id = raw_id.strip_prefix("//").unwrap_or(raw_id);
        if !(10..=128).contains(&id.len())
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        {
            return Err("The Google document descriptor is invalid".into());
        }
        return url::Url::parse(&format!("https://docs.google.com/{kind}/d/{id}/edit"))
            .map_err(|_| "The Google document descriptor is invalid".into());
    }

    let has_scheme = value.split_once(':').is_some_and(|(scheme, _)| {
        !scheme.is_empty()
            && scheme.bytes().enumerate().all(|(index, byte)| {
                byte.is_ascii_alphabetic()
                    || (index > 0 && (byte.is_ascii_digit() || matches!(byte, b'+' | b'.' | b'-')))
            })
    }) && !looks_like_host_port(value);
    if has_scheme
        && !value
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
        && !value
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://"))
    {
        return Err("Only HTTP and HTTPS addresses are supported".into());
    }
    let candidate = if has_scheme {
        value.to_string()
    } else {
        format!("https://{value}")
    };
    let parsed = url::Url::parse(&candidate).map_err(|_| "Enter a valid HTTP or HTTPS address")?;
    if !is_allowed_navigation(&parsed) {
        return Err("Only HTTP and HTTPS addresses without credentials are supported".into());
    }
    Ok(parsed)
}

#[cfg(any(desktop, test))]
fn is_allowed_navigation(url: &url::Url) -> bool {
    if !matches!(url.scheme(), "http" | "https")
        || url.as_str().len() > 8_192
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    let host = url.host_str().unwrap_or_default();
    let internal_tauri_host = host.ends_with(".localhost");
    let dev_server_host =
        url.port() == Some(VITE_DEV_PORT) && matches!(host, "localhost" | "127.0.0.1" | "[::1]");
    !internal_tauri_host && !dev_server_host
}

#[cfg(any(test, target_os = "windows", target_os = "linux"))]
fn profile_path(app_local_data_dir: &std::path::Path) -> std::path::PathBuf {
    app_local_data_dir.join(WEB_PROFILE_DIR)
}

#[cfg(any(test, target_os = "macos"))]
fn mac_profile_uses_identifier(version: &str) -> Option<bool> {
    let major = version.trim().split('.').next()?.parse::<u32>().ok()?;
    Some(major >= 14)
}

#[cfg(any(desktop, test))]
fn is_local_morrow_url(url: &url::Url) -> bool {
    let host = url.host_str().unwrap_or_default();
    let local_scheme = matches!(url.scheme(), "tauri" | "morrow-file") && host == "localhost";
    let local_http = matches!(url.scheme(), "http" | "https")
        && (host == "localhost" || host.ends_with(".localhost"));
    (local_scheme || local_http) && url.username().is_empty() && url.password().is_none()
}

#[cfg(desktop)]
fn host_context_is_authorized(webview_label: &str, window_label: &str, url: &url::Url) -> bool {
    webview_label == "main" && window_label == "main" && is_local_morrow_url(url)
}

#[cfg(desktop)]
fn authorize_host<R: Runtime>(source: &Webview<R>) -> Res<()> {
    let webview_label = source.label();
    let window_label = source.window_ref().label().to_string();
    let url = source
        .url()
        .map_err(|_| "The Morrow host URL could not be verified".to_string())?;
    if host_context_is_authorized(webview_label, &window_label, &url) {
        Ok(())
    } else {
        Err("Browser tab commands require a local Morrow page".into())
    }
}

#[cfg(desktop)]
fn child_label(id: &str) -> Res<String> {
    if !is_web_tab_id(id) {
        return Err("Invalid browser tab identity".into());
    }
    Ok(format!("morrow-web-{id}"))
}

#[cfg(desktop)]
fn child_for_id<R: Runtime>(app: &AppHandle<R>, id: &str) -> Res<Option<Webview<R>>> {
    let label = child_label(id)?;
    let child = app.get_webview(&label);
    if child
        .as_ref()
        .is_some_and(|child| child.window_ref().label() != "main")
    {
        return Err("The browser tab is attached to an unexpected window".into());
    }
    Ok(child)
}

#[cfg(desktop)]
fn set_child_bounds<R: Runtime>(child: &Webview<R>, bounds: BrowserBounds) -> Res<()> {
    let bounds = bounds.validate()?;
    if !bounds.visible() {
        let _ = child.hide();
        return Ok(());
    }
    child
        .set_position(tauri::LogicalPosition::new(bounds.x, bounds.y))
        .and_then(|()| child.set_size(tauri::LogicalSize::new(bounds.width, bounds.height)))
        .map_err(|error| format!("Could not position the isolated browser tab: {error}"))
}

#[cfg(desktop)]
fn isolated_profile_builder<R: Runtime>(
    app: &AppHandle<R>,
    builder: tauri::webview::WebviewBuilder<R>,
) -> Res<tauri::webview::WebviewBuilder<R>> {
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    {
        use tauri::Manager;
        let app_local_data_dir = app.path().app_local_data_dir().map_err(|error| {
            format!("Could not resolve isolated browser profile directory: {error}")
        })?;
        let directory = profile_path(&app_local_data_dir);
        std::fs::create_dir_all(&directory).map_err(|error| {
            format!("Could not create isolated browser profile directory: {error}")
        })?;
        return Ok(builder.data_directory(directory));
    }
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("/usr/bin/sw_vers")
            .arg("-productVersion")
            .output()
            .map_err(|error| format!("Could not verify macOS browser profile support: {error}"))?;
        if !output.status.success() {
            return Err("Could not verify macOS browser profile support".into());
        }
        let version = String::from_utf8_lossy(&output.stdout);
        match mac_profile_uses_identifier(&version) {
            Some(true) => Ok(builder.data_store_identifier(MAC_WEB_PROFILE_ID)),
            Some(false) => Ok(builder.incognito(true)),
            None => {
                Err("Could not verify macOS version; isolated browser tab is unavailable".into())
            }
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        let _ = (app, builder);
        Err("Isolated browser tabs are unavailable on this platform".into())
    }
}

#[cfg(desktop)]
fn emit_update<R: Runtime>(
    app: &AppHandle<R>,
    tab_id: &str,
    url: Option<String>,
    title: Option<String>,
) {
    use tauri::Emitter;
    let _ = app.emit_to(
        "main",
        "browser-tab:update",
        BrowserTabEvent {
            tab_id: tab_id.to_string(),
            url,
            title,
        },
    );
}

#[tauri::command]
pub async fn browser_tab_open<R: Runtime>(
    app: AppHandle<R>,
    source: Webview<R>,
    tab_id: String,
    address: String,
    bounds: BrowserBounds,
) -> Res<BrowserTabOpenResult> {
    #[cfg(desktop)]
    {
        use tauri::{Manager, WebviewUrl};
        authorize_host(&source)?;
        let url = normalize_browser_address(&address)?;
        let bounds = bounds.validate()?;
        if !bounds.visible() {
            return Err("The browser tab has no visible area".into());
        }
        let label = child_label(&tab_id)?;
        if let Some(child) = child_for_id(&app, &tab_id)? {
            let current_url = child.url().unwrap_or_else(|_| url.clone());
            child
                .hide()
                .map_err(|error| format!("Could not keep the browser tab hidden: {error}"))?;
            return Ok(BrowserTabOpenResult {
                url: current_url.to_string(),
            });
        }

        let host_window = app
            .get_window("main")
            .ok_or_else(|| "Morrow's main window is unavailable".to_string())?;
        let navigation_app = app.clone();
        let navigation_id = tab_id.clone();
        let title_app = app.clone();
        let title_id = tab_id.clone();
        let load_app = app.clone();
        let load_id = tab_id.clone();
        let builder = tauri::webview::WebviewBuilder::new(label, WebviewUrl::External(url.clone()))
            // Tauri injects its internal IPC bootstrap in every webview; this remote child gets no matching
            // capability, and must never receive a Morrow initialization script or privileged bridge.
            .on_navigation(move |target| {
                if !is_allowed_navigation(target) {
                    return false;
                }
                emit_update(
                    &navigation_app,
                    &navigation_id,
                    Some(target.as_str().to_string()),
                    None,
                );
                true
            })
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            .on_permission_request(|_, _| tauri::webview::PermissionResponse::Deny)
            .on_download(|_, _| false)
            .on_document_title_changed(move |child, title| {
                let url = child.url().ok().map(|url| url.to_string());
                emit_update(
                    &title_app,
                    &title_id,
                    url,
                    Some(title.chars().take(512).collect()),
                );
            })
            .on_page_load(move |child, payload| {
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                    let url = child.url().ok().map(|url| url.to_string());
                    emit_update(&load_app, &load_id, url, None);
                }
            })
            .disable_drag_drop_handler();
        let builder = isolated_profile_builder(&app, builder)?;
        let position = tauri::LogicalPosition::new(bounds.x, bounds.y);
        // WebviewBuilder has no pinned initial-visibility option. Create with no visible area,
        // then hide before handing the child back so only a current host intent can reveal it.
        let size = tauri::LogicalSize::new(0.0, 0.0);
        // Window::add_child synchronously waits for the main thread. Keep it off the command
        // dispatch/UI thread: the pinned Tauri API documents a Windows deadlock otherwise.
        let _child = tauri::async_runtime::spawn_blocking(move || {
            let child = host_window.add_child(builder, position, size)?;
            if let Err(error) = child.hide() {
                let _ = child.close();
                return Err(error);
            }
            Ok::<_, tauri::Error>(child)
        })
        .await
        .map_err(|error| format!("Could not create isolated browser tab: {error}"))?
        .map_err(|error| format!("Could not create isolated browser tab: {error}"))?;
        Ok(BrowserTabOpenResult {
            url: url.to_string(),
        })
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, source, tab_id, address, bounds);
        Err("Isolated browser tabs are unavailable on this platform".into())
    }
}

#[tauri::command]
pub fn browser_tab_navigate<R: Runtime>(
    app: AppHandle<R>,
    source: Webview<R>,
    tab_id: String,
    address: String,
) -> Res<BrowserTabOpenResult> {
    #[cfg(desktop)]
    {
        authorize_host(&source)?;
        let url = normalize_browser_address(&address)?;
        let child = child_for_id(&app, &tab_id)?
            .ok_or_else(|| "The isolated browser tab has not been opened".to_string())?;
        child
            .navigate(url.clone())
            .map_err(|error| format!("Could not navigate the browser tab: {error}"))?;
        Ok(BrowserTabOpenResult {
            url: url.to_string(),
        })
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, source, tab_id, address);
        Err("Isolated browser tabs are unavailable on this platform".into())
    }
}

#[tauri::command]
pub fn browser_tab_show<R: Runtime>(
    app: AppHandle<R>,
    source: Webview<R>,
    tab_id: String,
    bounds: BrowserBounds,
) -> Res<()> {
    #[cfg(desktop)]
    {
        authorize_host(&source)?;
        let bounds = bounds.validate()?;
        let Some(child) = child_for_id(&app, &tab_id)? else {
            return Ok(());
        };
        set_child_bounds(&child, bounds)?;
        if bounds.visible() {
            child
                .show()
                .map_err(|error| format!("Could not show the browser tab: {error}"))?;
        }
        Ok(())
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, source, tab_id, bounds);
        Err("Isolated browser tabs are unavailable on this platform".into())
    }
}

#[tauri::command]
pub fn browser_tab_hide<R: Runtime>(
    app: AppHandle<R>,
    source: Webview<R>,
    tab_id: String,
) -> Res<()> {
    #[cfg(desktop)]
    {
        authorize_host(&source)?;
        if let Some(child) = child_for_id(&app, &tab_id)? {
            child
                .hide()
                .map_err(|error| format!("Could not hide the browser tab: {error}"))?;
        }
        Ok(())
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, source, tab_id);
        Err("Isolated browser tabs are unavailable on this platform".into())
    }
}

#[tauri::command]
pub fn browser_tab_back<R: Runtime>(
    app: AppHandle<R>,
    source: Webview<R>,
    tab_id: String,
) -> Res<()> {
    #[cfg(desktop)]
    {
        authorize_host(&source)?;
        let child = child_for_id(&app, &tab_id)?
            .ok_or_else(|| "The isolated browser tab has not been opened".to_string())?;
        child
            .eval("history.back()")
            .map_err(|error| format!("Could not go back in the browser tab: {error}"))
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, source, tab_id);
        Err("Isolated browser tabs are unavailable on this platform".into())
    }
}

#[tauri::command]
pub fn browser_tab_forward<R: Runtime>(
    app: AppHandle<R>,
    source: Webview<R>,
    tab_id: String,
) -> Res<()> {
    #[cfg(desktop)]
    {
        authorize_host(&source)?;
        let child = child_for_id(&app, &tab_id)?
            .ok_or_else(|| "The isolated browser tab has not been opened".to_string())?;
        child
            .eval("history.forward()")
            .map_err(|error| format!("Could not go forward in the browser tab: {error}"))
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, source, tab_id);
        Err("Isolated browser tabs are unavailable on this platform".into())
    }
}

#[tauri::command]
pub fn browser_tab_reload<R: Runtime>(
    app: AppHandle<R>,
    source: Webview<R>,
    tab_id: String,
) -> Res<()> {
    #[cfg(desktop)]
    {
        authorize_host(&source)?;
        let child = child_for_id(&app, &tab_id)?
            .ok_or_else(|| "The isolated browser tab has not been opened".to_string())?;
        child
            .reload()
            .map_err(|error| format!("Could not reload the browser tab: {error}"))
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, source, tab_id);
        Err("Isolated browser tabs are unavailable on this platform".into())
    }
}

#[tauri::command]
pub fn browser_tab_close<R: Runtime>(
    app: AppHandle<R>,
    source: Webview<R>,
    tab_id: String,
) -> Res<()> {
    #[cfg(desktop)]
    {
        authorize_host(&source)?;
        if let Some(child) = child_for_id(&app, &tab_id)? {
            child
                .close()
                .map_err(|error| format!("Could not close the browser tab: {error}"))?;
        }
        Ok(())
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, source, tab_id);
        Err("Isolated browser tabs are unavailable on this platform".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_http_and_https_without_credentials() {
        assert!(normalize_browser_address("http://127.0.0.1:58080/fixture.html").is_ok());
        assert!(normalize_browser_address("https://example.test/path").is_ok());
        assert!(normalize_browser_address("example.test/path").is_ok());
        assert!(normalize_browser_address("javascript:alert(1)").is_err());
        assert!(normalize_browser_address("file:///secret").is_err());
        assert!(normalize_browser_address("https://user:pass@example.test").is_err());
    }

    #[test]
    fn google_descriptors_map_to_one_fixed_host() {
        let doc = normalize_browser_address("gdoc:abcDEFghij_123-XYZ").unwrap();
        let sheet = normalize_browser_address("gsheet://abcDEFghij_123-XYZ").unwrap();
        assert_eq!(
            doc.as_str(),
            "https://docs.google.com/document/d/abcDEFghij_123-XYZ/edit"
        );
        assert_eq!(
            sheet.as_str(),
            "https://docs.google.com/spreadsheets/d/abcDEFghij_123-XYZ/edit"
        );
        assert!(normalize_browser_address("gdoc://attacker.test/abcDEFghij_123-XYZ").is_err());
        assert!(normalize_browser_address("gsheet:short").is_err());
    }

    #[test]
    fn navigation_and_child_identity_fail_closed() {
        assert!(is_allowed_navigation(
            &url::Url::parse("http://127.0.0.1:58080/fixture.html").unwrap()
        ));
        assert!(!is_allowed_navigation(
            &url::Url::parse("file:///secret").unwrap()
        ));
        assert!(!is_allowed_navigation(
            &url::Url::parse("https://user:pass@example.test").unwrap()
        ));
        assert!(!is_allowed_navigation(
            &url::Url::parse("http://tauri.localhost/index.html").unwrap()
        ));
        assert!(!is_allowed_navigation(
            &url::Url::parse("http://morrow-file.localhost/vault/item.png").unwrap()
        ));
        assert!(!is_allowed_navigation(
            &url::Url::parse("http://localhost:5173/index.html").unwrap()
        ));
        assert!(is_allowed_navigation(
            &url::Url::parse("http://localhost:58080/fixture.html").unwrap()
        ));
        assert!(is_web_tab_id("0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1"));
        assert!(!is_web_tab_id("../../main"));
        assert!(!is_web_tab_id("0f6e37d9-8a5b-1f32-9b1e-74f53735c1a1"));
        assert!(is_local_morrow_url(
            &url::Url::parse("tauri://localhost/index.html").unwrap()
        ));
        assert!(is_local_morrow_url(
            &url::Url::parse("http://tauri.localhost/index.html").unwrap()
        ));
        assert!(!is_local_morrow_url(
            &url::Url::parse("https://example.test/index.html").unwrap()
        ));
        assert!(!is_local_morrow_url(
            &url::Url::parse("http://user@localhost/index.html").unwrap()
        ));
        assert!(host_context_is_authorized(
            "main",
            "main",
            &url::Url::parse("tauri://localhost/index.html").unwrap()
        ));
        assert!(!host_context_is_authorized(
            "morrow-web-0f6e37d9-8a5b-4f32-9b1e-74f53735c1a1",
            "main",
            &url::Url::parse("tauri://localhost/index.html").unwrap()
        ));
        assert!(!host_context_is_authorized(
            "main",
            "main",
            &url::Url::parse("https://example.test/index.html").unwrap()
        ));
    }

    #[test]
    fn browser_profile_is_separate_and_macos_mode_is_explicit() {
        assert!(profile_path(std::path::Path::new("C:/Morrow")).ends_with(WEB_PROFILE_DIR));
        assert_ne!(
            profile_path(std::path::Path::new("C:/Morrow")),
            std::path::Path::new("C:/Morrow")
        );
        assert_eq!(mac_profile_uses_identifier("14.6.1"), Some(true));
        assert_eq!(mac_profile_uses_identifier("13.7.6"), Some(false));
        assert_eq!(mac_profile_uses_identifier("unknown"), None);
    }

    #[test]
    fn browser_tab_open_leaves_the_child_hidden_until_the_host_shows_it() {
        let source = include_str!("browser_tabs.rs");
        let open = source
            .split("pub async fn browser_tab_open")
            .nth(1)
            .unwrap()
            .split("#[tauri::command]")
            .next()
            .unwrap();
        let show = source
            .split("pub fn browser_tab_show")
            .nth(1)
            .unwrap()
            .split("#[tauri::command]")
            .next()
            .unwrap();

        assert!(open.contains(".hide()"));
        assert!(!open.contains(".show()"));
        assert!(show.contains(".show()"));
    }
}
