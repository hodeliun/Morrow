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
    #[cfg(not(target_os = "linux"))]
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

    #[cfg(any(test, target_os = "linux"))]
    fn validate_for_viewport(self) -> Res<Self> {
        let values = [self.x, self.y, self.width, self.height];
        if values.iter().any(|value| !value.is_finite())
            || self.x.abs() > 30_000.0
            || self.y.abs() > 30_000.0
            || self.width < 0.0
            || self.height < 0.0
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

#[cfg(target_os = "linux")]
const BROWSER_OVERLAY_NAME: &str = "morrow-browser-tabs-overlay-v1";
#[cfg(target_os = "linux")]
const BROWSER_POSITIONER_NAME: &str = "morrow-browser-tab-positioner-v1";
#[cfg(target_os = "linux")]
const BROWSER_POSITIONER_STATE_KEY: &str = "morrow-browser-positioner-state-v1";
#[cfg(all(desktop, target_os = "linux"))]
const BROWSER_SESSION_SCOPE_ID: &str = "__morrow_web_session_scope__";

#[cfg(desktop)]
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum BrowserTabRestriction {
    PopupBlocked,
    PermissionDenied,
    #[cfg(not(target_os = "linux"))]
    DownloadBlocked,
    #[cfg(target_os = "linux")]
    DownloadBlockedSession,
}

#[cfg(desktop)]
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserTabEvent {
    tab_id: String,
    url: Option<String>,
    title: Option<String>,
    restriction: Option<BrowserTabRestriction>,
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

#[cfg(all(desktop, not(target_os = "linux")))]
async fn set_child_bounds<R: Runtime>(child: &Webview<R>, bounds: BrowserBounds) -> Res<()> {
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

#[cfg(target_os = "linux")]
async fn with_gtk_webview<R, T, F>(webview: &Webview<R>, operation: F) -> Res<T>
where
    R: Runtime,
    T: Send + 'static,
    F: FnOnce(tauri::webview::PlatformWebview) -> Res<T> + Send + 'static,
{
    // Tauri's pinned GTK hook dispatches to the UI thread without blocking it.
    let (sender, receiver) = tokio::sync::oneshot::channel();
    webview
        .with_webview(move |platform| {
            let _ = sender.send(operation(platform));
        })
        .map_err(|error| format!("Could not dispatch the GTK browser operation: {error}"))?;
    receiver
        .await
        .map_err(|_| "The GTK browser operation was cancelled".to_string())?
}

#[cfg(target_os = "linux")]
fn browser_overlay_in_box(parent: &gtk::Box) -> Res<gtk::Overlay> {
    use gtk::prelude::*;

    let overlays: Vec<_> = parent
        .children()
        .into_iter()
        .filter(|widget| widget.widget_name().as_str() == BROWSER_OVERLAY_NAME)
        .collect();
    if overlays.len() != 1 {
        return Err("The main browser viewport overlay is unavailable".into());
    }
    let overlay = overlays[0]
        .clone()
        .dynamic_cast::<gtk::Overlay>()
        .map_err(|_| "The main browser viewport overlay has an unexpected GTK type".to_string())?;
    if overlay.child().is_none() {
        return Err("The browser viewport overlay has no main webview".into());
    }
    Ok(overlay)
}

#[cfg(target_os = "linux")]
fn inherited_widget_direction(widget: &gtk::Widget) -> gtk::TextDirection {
    use gtk::prelude::*;

    let mut current = Some(widget.clone());
    while let Some(current_widget) = current {
        let direction = current_widget.direction();
        if direction != gtk::TextDirection::None {
            return direction;
        }
        current = current_widget.parent();
    }
    gtk::Widget::default_direction()
}

#[cfg(target_os = "linux")]
fn focused_widget_within(widget: &gtk::Widget) -> Option<gtk::Widget> {
    use gtk::prelude::*;

    widget
        .toplevel()
        .and_then(|toplevel| toplevel.dynamic_cast::<gtk::Window>().ok())
        .and_then(|window| window.focused_widget())
        .filter(|focused| focused == widget || focused.is_ancestor(widget))
}

#[cfg(any(test, target_os = "linux"))]
fn browser_positioner_geometry_matches_request(
    actual: (i32, i32, i32, i32),
    requested: (i32, i32, i32, i32),
) -> bool {
    requested.2 > 0 && requested.3 > 0 && actual == requested
}

#[cfg(any(test, target_os = "linux"))]
fn browser_positioner_request_is_current(
    current_generation: u64,
    is_visible: bool,
    pending: Option<(i32, i32, i32, i32)>,
    last_applied: Option<(i32, i32, i32, i32)>,
    expected_generation: u64,
    expected_bounds: (i32, i32, i32, i32),
) -> bool {
    if !is_visible || current_generation != expected_generation {
        return false;
    }
    pending.or(last_applied) == Some(expected_bounds)
}

#[cfg(any(test, target_os = "linux"))]
fn browser_positioner_commit_target(
    generation: u64,
    is_visible: bool,
    pending: Option<(i32, i32, i32, i32)>,
    last_applied: Option<(i32, i32, i32, i32)>,
) -> Option<(u64, (i32, i32, i32, i32))> {
    if !is_visible {
        return None;
    }
    pending.or(last_applied).map(|bounds| (generation, bounds))
}

#[cfg(target_os = "linux")]
#[derive(Default)]
struct BrowserPositionerState {
    generation: u64,
    pending_bounds: Option<(i32, i32, i32, i32)>,
    last_applied_bounds: Option<(i32, i32, i32, i32)>,
    is_visible: bool,
}

#[cfg(target_os = "linux")]
type SharedBrowserPositionerState = std::rc::Rc<std::cell::RefCell<BrowserPositionerState>>;

#[cfg(target_os = "linux")]
fn browser_positioner_state(positioner: &gtk::Fixed) -> Option<SharedBrowserPositionerState> {
    use gtk::prelude::*;

    // SAFETY: this private key is only stored and read here with this exact type on GTK's thread.
    unsafe {
        positioner
            .data::<SharedBrowserPositionerState>(BROWSER_POSITIONER_STATE_KEY)
            .map(|state| state.as_ref().clone())
    }
}

#[cfg(target_os = "linux")]
fn ensure_browser_positioner_state(positioner: &gtk::Fixed) -> SharedBrowserPositionerState {
    use gtk::prelude::*;

    if let Some(state) = browser_positioner_state(positioner) {
        return state;
    }
    let state = std::rc::Rc::new(std::cell::RefCell::new(BrowserPositionerState::default()));
    // SAFETY: the key is private to this module and all access uses SharedBrowserPositionerState.
    unsafe {
        positioner.set_data(BROWSER_POSITIONER_STATE_KEY, state.clone());
    }
    state
}

#[cfg(target_os = "linux")]
fn update_browser_positioner_request(
    state: &SharedBrowserPositionerState,
    bounds: Option<(i32, i32, i32, i32)>,
) -> u64 {
    let mut state = state.borrow_mut();
    state.generation = state.generation.wrapping_add(1).max(1);
    state.pending_bounds = bounds;
    state.is_visible = bounds.is_some();
    state.generation
}

#[cfg(target_os = "linux")]
fn mark_browser_positioner_applied(
    state: &SharedBrowserPositionerState,
    generation: u64,
    bounds: (i32, i32, i32, i32),
) -> bool {
    let mut state = state.borrow_mut();
    if !browser_positioner_request_is_current(
        state.generation,
        state.is_visible,
        state.pending_bounds,
        state.last_applied_bounds,
        generation,
        bounds,
    ) {
        return false;
    }
    state.pending_bounds = None;
    state.last_applied_bounds = Some(bounds);
    true
}

#[cfg(target_os = "linux")]
fn actual_browser_positioner_geometry(
    positioner: &gtk::Fixed,
    overlay: &gtk::Overlay,
) -> Option<(i32, i32, i32, i32)> {
    use gtk::prelude::*;

    if !positioner.is_mapped() {
        return None;
    }
    let parent_window = positioner.parent_window()?;
    let (_, _, window_width, window_height) = parent_window.geometry();
    let (x, y) = positioner.translate_coordinates(overlay, 0, 0)?;
    let width = positioner.allocated_width();
    let height = positioner.allocated_height();
    if width <= 0 || height <= 0 || (window_width, window_height) != (width, height) {
        return None;
    }
    Some((x, y, width, height))
}

#[cfg(target_os = "linux")]
fn actual_browser_child_geometry(
    child: &gtk::Widget,
    overlay: &gtk::Overlay,
) -> Option<(i32, i32, i32, i32)> {
    use gtk::prelude::*;

    if !child.is_mapped() || !child.has_window() {
        return None;
    }
    let (x, y) = child.translate_coordinates(overlay, 0, 0)?;
    let window = child.window()?;
    let width = child.allocated_width();
    let height = child.allocated_height();
    if width <= 0 || height <= 0 || (window.width(), window.height()) != (width, height) {
        return None;
    }
    Some((x, y, width, height))
}

#[cfg(target_os = "linux")]
fn set_browser_child_input_pass_through(child: &gtk::Widget, pass_through: bool) -> Res<()> {
    use gtk::prelude::*;

    if !child.has_window() {
        return if child.is_mapped() {
            Err("The isolated browser webview has no GTK input window".into())
        } else {
            Ok(())
        };
    }
    match child.window() {
        Some(window) => {
            window.set_pass_through(pass_through);
            Ok(())
        }
        None if !child.is_mapped() => Ok(()),
        None => Err("The isolated browser webview input window is unavailable".into()),
    }
}

#[cfg(target_os = "linux")]
fn schedule_browser_positioner_commit(
    positioner: glib::WeakRef<gtk::Fixed>,
    overlay: glib::WeakRef<gtk::Overlay>,
    child: glib::WeakRef<gtk::Widget>,
    state: SharedBrowserPositionerState,
) {
    use gtk::prelude::*;

    let pending = {
        let state = state.borrow();
        browser_positioner_commit_target(
            state.generation,
            state.is_visible,
            state.pending_bounds,
            state.last_applied_bounds,
        )
    };
    let Some((generation, bounds)) = pending else {
        return;
    };
    glib::idle_add_local_once(move || {
        {
            let state = state.borrow();
            if !browser_positioner_request_is_current(
                state.generation,
                state.is_visible,
                state.pending_bounds,
                state.last_applied_bounds,
                generation,
                bounds,
            ) {
                return;
            }
        }
        let Some(positioner) = positioner.upgrade() else {
            return;
        };
        let Some(overlay) = overlay.upgrade() else {
            return;
        };
        let Some(child) = child.upgrade() else {
            return;
        };
        if !positioner.is_visible() || !overlay.is_mapped() {
            return;
        }
        let Some(positioner_bounds) = actual_browser_positioner_geometry(&positioner, &overlay)
        else {
            return;
        };
        if !browser_positioner_geometry_matches_request(positioner_bounds, bounds) {
            return;
        }

        // The wrapper now has its committed physical geometry. Map a first-show child only here.
        if !child.is_visible() {
            child.show_all();
        }
        if set_browser_child_input_pass_through(&child, true).is_err() {
            child.hide();
            update_browser_positioner_request(&state, None);
            return;
        }
        let Some(child_bounds) = actual_browser_child_geometry(&child, &overlay) else {
            return;
        };
        if !browser_positioner_geometry_matches_request(child_bounds, bounds) {
            return;
        }
        if !mark_browser_positioner_applied(&state, generation, bounds) {
            return;
        }
        if set_browser_child_input_pass_through(&child, false).is_err() {
            child.hide();
            update_browser_positioner_request(&state, None);
            return;
        }
        overlay.set_overlay_pass_through(&positioner, false);
    });
}

#[cfg(target_os = "linux")]
fn connect_browser_positioner_commit_signals(
    positioner: &gtk::Fixed,
    overlay: &gtk::Overlay,
    child: &gtk::Widget,
) {
    use gtk::prelude::*;

    let state = ensure_browser_positioner_state(positioner);
    let positioner_weak = glib::WeakRef::new();
    positioner_weak.set(Some(positioner));
    let overlay_weak = glib::WeakRef::new();
    overlay_weak.set(Some(overlay));
    let child_weak = glib::WeakRef::new();
    child_weak.set(Some(child));

    let positioner_for_size = positioner_weak.clone();
    let overlay_for_size = overlay_weak.clone();
    let child_for_size = child_weak.clone();
    let state_for_size = state.clone();
    positioner.connect_size_allocate(move |_, _| {
        schedule_browser_positioner_commit(
            positioner_for_size.clone(),
            overlay_for_size.clone(),
            child_for_size.clone(),
            state_for_size.clone(),
        );
    });

    let positioner_for_map = positioner_weak.clone();
    let overlay_for_map = overlay_weak.clone();
    let child_for_map = child_weak.clone();
    let state_for_map = state.clone();
    positioner.connect_map(move |_| {
        schedule_browser_positioner_commit(
            positioner_for_map.clone(),
            overlay_for_map.clone(),
            child_for_map.clone(),
            state_for_map.clone(),
        );
    });

    let positioner_for_child_size = positioner_weak.clone();
    let overlay_for_child_size = overlay_weak.clone();
    let child_for_child_size = child_weak.clone();
    let state_for_child_size = state.clone();
    child.connect_size_allocate(move |_, _| {
        schedule_browser_positioner_commit(
            positioner_for_child_size.clone(),
            overlay_for_child_size.clone(),
            child_for_child_size.clone(),
            state_for_child_size.clone(),
        );
    });

    let positioner_for_child_map = positioner_weak;
    let overlay_for_child_map = overlay_weak;
    let child_for_child_map = child_weak;
    let state_for_child_map = state;
    child.connect_map(move |child| {
        if set_browser_child_input_pass_through(child, true).is_err() {
            child.hide();
            if let Some(positioner) = positioner_for_child_map.upgrade() {
                if let Some(state) = browser_positioner_state(&positioner) {
                    update_browser_positioner_request(&state, None);
                }
            }
            return;
        }
        schedule_browser_positioner_commit(
            positioner_for_child_map.clone(),
            overlay_for_child_map.clone(),
            child_for_child_map.clone(),
            state_for_child_map.clone(),
        );
    });
}

#[cfg(target_os = "linux")]
fn ensure_browser_tab_overlay(main: &webkit2gtk::WebView) -> Res<()> {
    use gtk::prelude::*;

    let main_widget = main.clone().upcast::<gtk::Widget>();
    let parent = main_widget
        .parent()
        .ok_or_else(|| "The main browser webview has no GTK parent".to_string())?;
    if let Ok(overlay) = parent.clone().dynamic_cast::<gtk::Overlay>() {
        if overlay.widget_name().as_str() != BROWSER_OVERLAY_NAME
            || overlay.child().as_ref() != Some(&main_widget)
        {
            return Err("The main browser webview has an unexpected GTK overlay".into());
        }
        return Ok(());
    }

    let box_parent = parent
        .dynamic_cast::<gtk::Box>()
        .map_err(|_| "The main browser webview is not inside Tauri's GTK box".to_string())?;
    let position = box_parent.child_position(&main_widget);
    if position < 0 {
        return Err("The main browser webview is missing from Tauri's GTK box".into());
    }
    let (expand, fill, padding, pack_type) = box_parent.query_child_packing(&main_widget);
    let pack_at_start = match pack_type {
        gtk::PackType::Start => true,
        gtk::PackType::End => false,
        _ => return Err("Tauri's GTK box uses unsupported browser packing".into()),
    };
    let was_visible = main_widget.is_visible();
    let was_child_visible = main_widget.is_child_visible();
    let focused_widget = focused_widget_within(&main_widget);

    // Preserve Tauri's primary widget and GTK box packing; the overlay bounds only its children.
    let overlay = gtk::Overlay::new();
    overlay.set_widget_name(BROWSER_OVERLAY_NAME);
    overlay.set_hexpand(true);
    overlay.set_vexpand(true);
    overlay.set_halign(gtk::Align::Fill);
    overlay.set_valign(gtk::Align::Fill);
    box_parent.remove(&main_widget);
    overlay.add(&main_widget);
    if pack_at_start {
        box_parent.pack_start(&overlay, expand, fill, padding);
    } else {
        box_parent.pack_end(&overlay, expand, fill, padding);
    }
    box_parent.reorder_child(&overlay, position);
    main_widget.set_child_visible(was_child_visible);
    if was_visible {
        main_widget.show();
        overlay.show();
    } else {
        main_widget.hide();
        overlay.hide();
    }
    if main_widget.is_visible() && main_widget.is_child_visible() {
        if let Some(focused_widget) = focused_widget {
            focused_widget.grab_focus();
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn attach_browser_tab_overlay(child: &webkit2gtk::WebView) -> Res<()> {
    use gtk::prelude::*;

    let child_widget = child.clone().upcast::<gtk::Widget>();
    let parent = child_widget
        .parent()
        .ok_or_else(|| "The isolated browser webview has no GTK parent".to_string())?;
    if let Ok(positioner) = parent.clone().dynamic_cast::<gtk::Fixed>() {
        let overlay = positioner
            .parent()
            .and_then(|parent| parent.dynamic_cast::<gtk::Overlay>().ok())
            .filter(|overlay| overlay.widget_name().as_str() == BROWSER_OVERLAY_NAME);
        let is_child = positioner
            .children()
            .iter()
            .any(|widget| widget == &child_widget);
        if positioner.widget_name().as_str() == BROWSER_POSITIONER_NAME
            && overlay.is_some()
            && is_child
        {
            if let Some(state) = browser_positioner_state(&positioner) {
                update_browser_positioner_request(&state, None);
            }
            if let Some(overlay) = overlay {
                overlay.set_overlay_pass_through(&positioner, true);
            }
            if let Err(error) = set_browser_child_input_pass_through(&child_widget, true) {
                child_widget.hide();
                positioner.hide();
                return Err(error);
            }
            child_widget.hide();
            positioner.set_direction(gtk::TextDirection::Ltr);
            positioner.set_halign(gtk::Align::Start);
            positioner.set_valign(gtk::Align::Start);
            positioner.hide();
            return Ok(());
        }
        return Err("The isolated browser webview has an unexpected GTK positioner".into());
    }
    if parent.clone().dynamic_cast::<gtk::Overlay>().is_ok() {
        return Err("The isolated browser webview has an unexpected GTK overlay".into());
    }

    set_browser_child_input_pass_through(&child_widget, true)?;
    child_widget.hide();
    let box_parent = parent
        .dynamic_cast::<gtk::Box>()
        .map_err(|_| "The isolated browser webview is not inside Tauri's GTK box".to_string())?;
    let overlay = browser_overlay_in_box(&box_parent)?;
    let direction = inherited_widget_direction(&child_widget);
    child_widget.hide();
    box_parent.remove(&child_widget);

    let positioner = gtk::Fixed::new();
    positioner.set_widget_name(BROWSER_POSITIONER_NAME);
    // Use LTR only for physical placement; preserve the WebView's inherited site direction.
    positioner.set_direction(gtk::TextDirection::Ltr);
    positioner.set_halign(gtk::Align::Start);
    positioner.set_valign(gtk::Align::Start);
    positioner.set_can_focus(false);
    positioner.set_hexpand(false);
    positioner.set_vexpand(false);
    positioner.set_margin_start(0);
    positioner.set_margin_end(0);
    positioner.set_margin_top(0);
    positioner.set_margin_bottom(0);
    positioner.set_size_request(0, 0);
    child_widget.set_direction(direction);
    child_widget.set_halign(gtk::Align::Fill);
    child_widget.set_valign(gtk::Align::Fill);
    child_widget.set_size_request(0, 0);
    positioner.put(&child_widget, 0, 0);
    connect_browser_positioner_commit_signals(&positioner, &overlay, &child_widget);
    overlay.add_overlay(&positioner);
    // Keep hidden positioners out of hit testing until their visible allocation is current.
    overlay.set_overlay_pass_through(&positioner, true);
    child_widget.hide();
    positioner.hide();
    Ok(())
}

#[cfg(target_os = "linux")]
fn hide_browser_tab_widgets(child_widget: &gtk::Widget) {
    use gtk::prelude::*;

    if let Some(positioner) = child_widget
        .parent()
        .and_then(|parent| parent.dynamic_cast::<gtk::Fixed>().ok())
        .filter(|positioner| positioner.widget_name().as_str() == BROWSER_POSITIONER_NAME)
    {
        if let Some(state) = browser_positioner_state(&positioner) {
            update_browser_positioner_request(&state, None);
        }
        if let Some(overlay) = positioner
            .parent()
            .and_then(|parent| parent.dynamic_cast::<gtk::Overlay>().ok())
            .filter(|overlay| overlay.widget_name().as_str() == BROWSER_OVERLAY_NAME)
        {
            overlay.set_overlay_pass_through(&positioner, true);
        }
        let _ = set_browser_child_input_pass_through(child_widget, true);
        child_widget.hide();
        positioner.hide();
    } else {
        child_widget.hide();
    }
}

#[cfg(target_os = "linux")]
fn hide_browser_tab_overlay(child: &webkit2gtk::WebView) -> Res<()> {
    use gtk::prelude::*;

    let child_widget = child.clone().upcast::<gtk::Widget>();
    hide_browser_tab_widgets(&child_widget);
    let positioner = child_widget
        .parent()
        .and_then(|parent| parent.dynamic_cast::<gtk::Fixed>().ok())
        .filter(|positioner| positioner.widget_name().as_str() == BROWSER_POSITIONER_NAME)
        .ok_or_else(|| "The isolated browser positioner is unavailable".to_string())?;
    positioner
        .parent()
        .and_then(|parent| parent.dynamic_cast::<gtk::Overlay>().ok())
        .filter(|parent| parent.widget_name().as_str() == BROWSER_OVERLAY_NAME)
        .ok_or_else(|| "The isolated browser viewport is unavailable".to_string())?;
    Ok(())
}

#[cfg(target_os = "linux")]
fn detach_browser_tab_overlay(child: &webkit2gtk::WebView) -> Res<()> {
    use gtk::prelude::*;

    let child_widget = child.clone().upcast::<gtk::Widget>();
    hide_browser_tab_widgets(&child_widget);
    let positioner = child_widget
        .parent()
        .and_then(|parent| parent.dynamic_cast::<gtk::Fixed>().ok())
        .filter(|positioner| positioner.widget_name().as_str() == BROWSER_POSITIONER_NAME)
        .ok_or_else(|| "The isolated browser positioner is unavailable".to_string())?;
    let overlay = positioner
        .parent()
        .and_then(|parent| parent.dynamic_cast::<gtk::Overlay>().ok())
        .filter(|overlay| overlay.widget_name().as_str() == BROWSER_OVERLAY_NAME)
        .ok_or_else(|| "The isolated browser viewport is unavailable".to_string())?;
    if !positioner
        .children()
        .iter()
        .any(|widget| widget == &child_widget)
        || !overlay
            .children()
            .iter()
            .any(|widget| widget == &positioner.clone().upcast::<gtk::Widget>())
    {
        return Err("The isolated browser GTK positioner has unexpected children".into());
    }
    positioner.remove(&child_widget);
    overlay.remove(&positioner);
    Ok(())
}

#[cfg(any(test, target_os = "linux"))]
fn browser_bounds_in_viewport(
    bounds: BrowserBounds,
    viewport_width: i32,
    viewport_height: i32,
) -> Res<(i32, i32, i32, i32)> {
    let bounds = bounds.validate_for_viewport()?;
    if !bounds.visible() || viewport_width <= 0 || viewport_height <= 0 {
        return Err("The browser tab has no visible area in the main viewport".into());
    }

    let width = f64::from(viewport_width);
    let height = f64::from(viewport_height);
    let left = bounds.x.max(0.0).min(width).floor() as i32;
    let top = bounds.y.max(0.0).min(height).floor() as i32;
    let right = (bounds.x + bounds.width).max(0.0).min(width).ceil() as i32;
    let bottom = (bounds.y + bounds.height).max(0.0).min(height).ceil() as i32;
    if right <= left || bottom <= top {
        return Err("The browser tab is outside the main viewport".into());
    }
    Ok((left, top, right - left, bottom - top))
}

#[cfg(target_os = "linux")]
async fn ensure_browser_tab_overlay_for_host<R: Runtime>(host: &Webview<R>) -> Res<()> {
    with_gtk_webview(host, |platform| {
        ensure_browser_tab_overlay(&platform.inner())
    })
    .await
}

#[cfg(target_os = "linux")]
async fn attach_browser_tab_overlay_for_child<R: Runtime>(child: &Webview<R>) -> Res<()> {
    with_gtk_webview(child, |platform| {
        attach_browser_tab_overlay(&platform.inner())
    })
    .await
}

#[cfg(target_os = "linux")]
async fn hide_browser_tab_overlay_for_child<R: Runtime>(child: &Webview<R>) -> Res<()> {
    with_gtk_webview(child, |platform| {
        hide_browser_tab_overlay(&platform.inner())
    })
    .await
}

#[cfg(target_os = "linux")]
async fn detach_browser_tab_overlay_for_child<R: Runtime>(child: &Webview<R>) -> Res<()> {
    with_gtk_webview(child, |platform| {
        detach_browser_tab_overlay(&platform.inner())
    })
    .await
}

#[cfg(target_os = "linux")]
fn create_hidden_browser_tab_on_main_thread<R: Runtime>(
    host_window: tauri::Window<R>,
    builder: tauri::webview::WebviewBuilder<R>,
    position: tauri::LogicalPosition<f64>,
    size: tauri::LogicalSize<f64>,
) -> Res<Webview<R>> {
    // On GTK, pinned Wry dispatches add_child's main-thread task inline before returning its result.
    // Keep this closure synchronous; no dispatcher or async wait belongs on the GTK thread.
    let child = host_window
        .add_child(builder, position, size)
        .map_err(|error| format!("Could not create isolated browser tab: {error}"))?;

    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    if let Err(error) = child.with_webview(move |platform| {
        use gtk::prelude::*;

        let webview = platform.inner();
        let widget = webview.clone().upcast::<gtk::Widget>();
        widget.hide();
        let _ = sender.send(attach_browser_tab_overlay(&webview));
    }) {
        let _ = child.hide();
        let _ = child.close();
        return Err(format!("Could not attach isolated browser tab: {error}"));
    }
    match receiver.try_recv() {
        Ok(Ok(())) => Ok(child),
        Ok(Err(error)) => {
            let _ = child.close();
            Err(error)
        }
        Err(_) => {
            let _ = child.hide();
            let _ = child.close();
            Err("The pinned GTK webview operation did not run synchronously".into())
        }
    }
}

#[cfg(target_os = "linux")]
async fn create_hidden_browser_tab<R: Runtime>(
    host_window: tauri::Window<R>,
    builder: tauri::webview::WebviewBuilder<R>,
    position: tauri::LogicalPosition<f64>,
    size: tauri::LogicalSize<f64>,
) -> Res<Webview<R>> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let dispatch_window = host_window.clone();
    dispatch_window
        .run_on_main_thread(move || {
            let result =
                create_hidden_browser_tab_on_main_thread(host_window, builder, position, size);
            let _ = sender.send(result);
        })
        .map_err(|error| format!("Could not dispatch browser creation to GTK: {error}"))?;
    receiver
        .await
        .map_err(|_| "GTK browser creation was cancelled".to_string())?
}

#[cfg(target_os = "linux")]
async fn set_child_bounds<R: Runtime>(child: &Webview<R>, bounds: BrowserBounds) -> Res<()> {
    let bounds = match bounds.validate_for_viewport() {
        Ok(bounds) => bounds,
        Err(error) => {
            if hide_browser_tab_overlay_for_child(child).await.is_err() {
                let _ = child.hide();
            }
            return Err(error);
        }
    };
    if !bounds.visible() {
        return hide_browser_tab_overlay_for_child(child).await;
    }
    let prepared = with_gtk_webview(child, |platform| {
        use gtk::prelude::*;

        let child_widget = platform.inner().upcast::<gtk::Widget>();
        let positioner = child_widget
            .parent()
            .and_then(|parent| parent.dynamic_cast::<gtk::Fixed>().ok())
            .filter(|positioner| positioner.widget_name().as_str() == BROWSER_POSITIONER_NAME)
            .ok_or_else(|| {
                "The isolated browser webview is outside its GTK positioner".to_string()
            })?;
        let overlay = positioner
            .parent()
            .and_then(|parent| parent.dynamic_cast::<gtk::Overlay>().ok())
            .filter(|overlay| overlay.widget_name().as_str() == BROWSER_OVERLAY_NAME)
            .ok_or_else(|| "The isolated browser viewport is unavailable".to_string())?;
        if !positioner
            .children()
            .iter()
            .any(|widget| widget == &child_widget)
            || !overlay
                .children()
                .iter()
                .any(|widget| widget == &positioner.clone().upcast::<gtk::Widget>())
        {
            return Err("The isolated browser GTK positioner has unexpected children".into());
        }
        let state = browser_positioner_state(&positioner)
            .ok_or_else(|| "The isolated browser positioner state is unavailable".to_string())?;
        update_browser_positioner_request(&state, None);
        overlay.set_overlay_pass_through(&positioner, true);
        set_browser_child_input_pass_through(&child_widget, true)
    })
    .await;
    if let Err(error) = prepared {
        if hide_browser_tab_overlay_for_child(child).await.is_err() {
            let _ = child.hide();
        }
        return Err(error);
    }
    if let Err(error) = child
        .set_position(tauri::LogicalPosition::new(bounds.x, bounds.y))
        .and_then(|()| child.set_size(tauri::LogicalSize::new(bounds.width, bounds.height)))
    {
        if hide_browser_tab_overlay_for_child(child).await.is_err() {
            let _ = child.hide();
        }
        return Err(format!(
            "Could not store the isolated browser bounds: {error}"
        ));
    }
    let result = with_gtk_webview(child, move |platform| {
        use gtk::prelude::*;

        let child_widget = platform.inner().upcast::<gtk::Widget>();
        let positioned = (|| {
            let positioner = child_widget
                .parent()
                .and_then(|parent| parent.dynamic_cast::<gtk::Fixed>().ok())
                .filter(|positioner| positioner.widget_name().as_str() == BROWSER_POSITIONER_NAME)
                .ok_or_else(|| {
                    "The isolated browser webview is outside its GTK positioner".to_string()
                })?;
            let overlay = positioner
                .parent()
                .and_then(|parent| parent.dynamic_cast::<gtk::Overlay>().ok())
                .filter(|overlay| overlay.widget_name().as_str() == BROWSER_OVERLAY_NAME)
                .ok_or_else(|| "The isolated browser viewport is unavailable".to_string())?;
            if !positioner
                .children()
                .iter()
                .any(|widget| widget == &child_widget)
                || !overlay
                    .children()
                    .iter()
                    .any(|widget| widget == &positioner.clone().upcast::<gtk::Widget>())
            {
                return Err("The isolated browser GTK positioner has unexpected children".into());
            }
            let state = browser_positioner_state(&positioner).ok_or_else(|| {
                "The isolated browser positioner state is unavailable".to_string()
            })?;
            overlay.set_overlay_pass_through(&positioner, true);
            set_browser_child_input_pass_through(&child_widget, true)?;
            let main_widget = overlay
                .child()
                .ok_or_else(|| "The main browser viewport is unavailable".to_string())?;
            let (x, y, width, height) = browser_bounds_in_viewport(
                bounds,
                main_widget.allocated_width(),
                main_widget.allocated_height(),
            )?;
            positioner.set_direction(gtk::TextDirection::Ltr);
            positioner.set_halign(gtk::Align::Start);
            positioner.set_valign(gtk::Align::Start);
            positioner.set_margin_start(x);
            positioner.set_margin_top(y);
            positioner.set_margin_end(0);
            positioner.set_margin_bottom(0);
            positioner.set_size_request(width, height);
            child_widget.set_size_request(width, height);
            positioner.move_(&child_widget, 0, 0);
            positioner.queue_resize();
            child_widget.queue_resize();
            positioner.show();
            let expected = (x, y, width, height);
            update_browser_positioner_request(&state, Some(expected));
            let positioner_weak = glib::WeakRef::new();
            positioner_weak.set(Some(&positioner));
            let overlay_weak = glib::WeakRef::new();
            overlay_weak.set(Some(&overlay));
            let child_weak = glib::WeakRef::new();
            child_weak.set(Some(&child_widget));
            schedule_browser_positioner_commit(positioner_weak, overlay_weak, child_weak, state);
            Ok(())
        })();
        if positioned.is_err() {
            hide_browser_tab_widgets(&child_widget);
        }
        positioned
    })
    .await;
    if result.is_err() {
        if hide_browser_tab_overlay_for_child(child).await.is_err() {
            let _ = child.hide();
        }
    }
    result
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
            restriction: None,
        },
    );
}

#[cfg(desktop)]
fn emit_restriction<R: Runtime>(
    app: &AppHandle<R>,
    tab_id: &str,
    restriction: BrowserTabRestriction,
) {
    use tauri::Emitter;
    let _ = app.emit_to(
        "main",
        "browser-tab:update",
        BrowserTabEvent {
            tab_id: tab_id.to_string(),
            url: None,
            title: None,
            restriction: Some(restriction),
        },
    );
}

#[cfg(desktop)]
fn emit_download_restriction<R: Runtime>(app: &AppHandle<R>, tab_id: &str) {
    #[cfg(target_os = "linux")]
    {
        let _ = tab_id;
        // Wry registers Linux downloads on a shared WebContext, which does not identify the source WebView.
        emit_restriction(
            app,
            BROWSER_SESSION_SCOPE_ID,
            BrowserTabRestriction::DownloadBlockedSession,
        );
    }
    #[cfg(not(target_os = "linux"))]
    emit_restriction(app, tab_id, BrowserTabRestriction::DownloadBlocked);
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
        #[cfg(target_os = "linux")]
        let bounds = bounds.validate_for_viewport()?;
        #[cfg(not(target_os = "linux"))]
        let bounds = bounds.validate()?;
        if !bounds.visible() {
            return Err("The browser tab has no visible area".into());
        }
        let label = child_label(&tab_id)?;
        #[cfg(target_os = "linux")]
        ensure_browser_tab_overlay_for_host(&source).await?;
        if let Some(child) = child_for_id(&app, &tab_id)? {
            let current_url = child.url().unwrap_or_else(|_| url.clone());
            #[cfg(target_os = "linux")]
            if let Err(error) = attach_browser_tab_overlay_for_child(&child).await {
                let _ = child.close();
                return Err(error);
            }
            #[cfg(not(target_os = "linux"))]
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
        let popup_app = app.clone();
        let popup_id = tab_id.clone();
        let permission_app = app.clone();
        let permission_id = tab_id.clone();
        let download_app = app.clone();
        let download_id = tab_id.clone();
        let builder = tauri::webview::WebviewBuilder::new(label, WebviewUrl::External(url.clone()))
            // Tauri injects its internal IPC bootstrap in every webview; this remote child gets no matching
            // capability, and must never receive a Morrow initialization script or privileged bridge.
            // Wry has no app-level file-chooser callback; uploads use the platform WebView picker.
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
            .on_new_window(move |_, _| {
                emit_restriction(&popup_app, &popup_id, BrowserTabRestriction::PopupBlocked);
                tauri::webview::NewWindowResponse::Deny
            })
            .on_permission_request(move |_, _| {
                emit_restriction(
                    &permission_app,
                    &permission_id,
                    BrowserTabRestriction::PermissionDenied,
                );
                tauri::webview::PermissionResponse::Deny
            })
            .on_download(move |_, _| {
                emit_download_restriction(&download_app, &download_id);
                false
            })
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
        #[cfg(target_os = "linux")]
        let builder = builder.focused(false);
        let builder = isolated_profile_builder(&app, builder)?;
        let position = tauri::LogicalPosition::new(bounds.x, bounds.y);
        // Wry shows GTK children during construction; Linux must attach and hide in the same UI task.
        let size = tauri::LogicalSize::new(0.0, 0.0);
        #[cfg(target_os = "linux")]
        let _child = create_hidden_browser_tab(host_window, builder, position, size).await?;
        #[cfg(not(target_os = "linux"))]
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
pub async fn browser_tab_show<R: Runtime>(
    app: AppHandle<R>,
    source: Webview<R>,
    tab_id: String,
    bounds: BrowserBounds,
) -> Res<()> {
    #[cfg(desktop)]
    {
        authorize_host(&source)?;
        let Some(child) = child_for_id(&app, &tab_id)? else {
            return Ok(());
        };
        #[cfg(target_os = "linux")]
        let bounds = match bounds.validate_for_viewport() {
            Ok(bounds) => bounds,
            Err(error) => {
                if hide_browser_tab_overlay_for_child(&child).await.is_err() {
                    let _ = child.hide();
                }
                return Err(error);
            }
        };
        #[cfg(not(target_os = "linux"))]
        let bounds = match bounds.validate() {
            Ok(bounds) => bounds,
            Err(error) => {
                let _ = child.hide();
                return Err(error);
            }
        };
        if let Err(error) = set_child_bounds(&child, bounds).await {
            #[cfg(not(target_os = "linux"))]
            let _ = child.hide();
            return Err(error);
        }
        #[cfg(not(target_os = "linux"))]
        if bounds.visible() {
            if let Err(error) = child.show() {
                let _ = child.hide();
                return Err(format!("Could not show the browser tab: {error}"));
            }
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
pub async fn browser_tab_hide<R: Runtime>(
    app: AppHandle<R>,
    source: Webview<R>,
    tab_id: String,
) -> Res<()> {
    #[cfg(desktop)]
    {
        authorize_host(&source)?;
        if let Some(child) = child_for_id(&app, &tab_id)? {
            #[cfg(target_os = "linux")]
            if let Err(error) = hide_browser_tab_overlay_for_child(&child).await {
                let _ = child.hide();
                return Err(error);
            }
            #[cfg(not(target_os = "linux"))]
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
pub async fn browser_tab_close<R: Runtime>(
    app: AppHandle<R>,
    source: Webview<R>,
    tab_id: String,
) -> Res<()> {
    #[cfg(desktop)]
    {
        authorize_host(&source)?;
        if let Some(child) = child_for_id(&app, &tab_id)? {
            #[cfg(target_os = "linux")]
            let detached = detach_browser_tab_overlay_for_child(&child).await;
            child
                .close()
                .map_err(|error| format!("Could not close the browser tab: {error}"))?;
            #[cfg(target_os = "linux")]
            detached?;
        }
        Ok(())
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, source, tab_id);
        Err("Isolated browser tabs are unavailable on this platform".into())
    }
}

/// Clears the isolated Morrow Web profile shared by the internal site tabs.
/// It is deliberately invoked on the child WebView, never on the privileged host renderer.
#[tauri::command]
pub fn browser_tab_clear_data<R: Runtime>(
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
            .clear_all_browsing_data()
            .map_err(|error| format!("Could not request clearing isolated site data: {error}"))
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
        let source = include_str!("browser_tabs.rs");
        let profile_builder = source
            .split("fn isolated_profile_builder")
            .nth(1)
            .unwrap()
            .split("#[tauri::command]")
            .next()
            .unwrap();

        assert!(profile_path(std::path::Path::new("C:/Morrow")).ends_with(WEB_PROFILE_DIR));
        assert_ne!(
            profile_path(std::path::Path::new("C:/Morrow")),
            std::path::Path::new("C:/Morrow")
        );
        assert!(profile_builder.contains("builder.data_directory(directory)"));
        assert!(profile_builder.contains("builder.data_store_identifier(MAC_WEB_PROFILE_ID)"));
        assert!(profile_builder.contains("builder.incognito(true)"));
        assert_eq!(mac_profile_uses_identifier("14.6.1"), Some(true));
        assert_eq!(mac_profile_uses_identifier("13.7.6"), Some(false));
        assert_eq!(mac_profile_uses_identifier("unknown"), None);
    }

    #[test]
    fn clearing_data_uses_only_the_isolated_child_profile() {
        let source = include_str!("browser_tabs.rs");
        let clear = source
            .split("pub fn browser_tab_clear_data")
            .nth(1)
            .unwrap()
            .split("#[cfg(test)]")
            .next()
            .unwrap();

        assert!(clear.contains("authorize_host(&source)?"));
        assert!(clear.contains("child_for_id(&app, &tab_id)?"));
        assert!(clear.contains(".clear_all_browsing_data()"));
        assert!(!clear.contains("source.clear_all_browsing_data()"));
    }

    #[test]
    fn native_restrictions_are_reported_without_changing_the_default_denials() {
        let source = include_str!("browser_tabs.rs");
        let open = source
            .split("pub async fn browser_tab_open")
            .nth(1)
            .unwrap()
            .split("#[tauri::command]")
            .next()
            .unwrap();

        assert!(open.contains("BrowserTabRestriction::PopupBlocked"));
        assert!(open.contains("BrowserTabRestriction::PermissionDenied"));
        assert!(open.contains("emit_download_restriction(&download_app, &download_id)"));
        assert!(open.contains("NewWindowResponse::Deny"));
        assert!(open.contains("PermissionResponse::Deny"));
        assert!(open.contains("                false\n            })"));

        let download_report = source
            .split("fn emit_download_restriction")
            .nth(1)
            .unwrap()
            .split("#[tauri::command]")
            .next()
            .unwrap();
        assert!(download_report.contains("#[cfg(target_os = \"linux\")]"));
        assert!(download_report.contains("BROWSER_SESSION_SCOPE_ID"));
        assert!(download_report.contains("BrowserTabRestriction::DownloadBlockedSession"));
        assert!(download_report.contains("BrowserTabRestriction::DownloadBlocked"));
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
            .split("pub async fn browser_tab_show")
            .nth(1)
            .unwrap()
            .split("#[tauri::command]")
            .next()
            .unwrap();

        assert!(open.contains(".hide()"));
        assert!(!open.contains(".show()"));
        assert!(show.contains(".show()"));
    }

    #[cfg(test)]
    #[test]
    fn browser_tab_show_hides_non_linux_child_when_bounds_update_fails() {
        let source = include_str!("browser_tabs.rs");
        let show = source
            .split("pub async fn browser_tab_show")
            .nth(1)
            .unwrap()
            .split("#[tauri::command]")
            .next()
            .unwrap();
        let failure = show
            .split("if let Err(error) = set_child_bounds(&child, bounds).await {")
            .nth(1)
            .unwrap()
            .split("return Err(error);")
            .next()
            .unwrap();

        assert!(failure.contains("#[cfg(not(target_os = \"linux\"))]"));
        assert!(failure.contains("let _ = child.hide();"));
    }

    #[cfg(test)]
    #[test]
    fn linux_overlay_reparent_restores_only_preexisting_main_widget_focus() {
        let source = include_str!("browser_tabs.rs");
        let ensure = source
            .split("fn ensure_browser_tab_overlay")
            .nth(1)
            .unwrap()
            .split("#[cfg(target_os = \"linux\")]\nfn attach_browser_tab_overlay")
            .next()
            .unwrap();

        assert!(ensure.contains("focused_widget_within(&main_widget)"));
        assert!(ensure.contains("if let Some(focused_widget) = focused_widget"));
        assert!(source.contains(".and_then(|window| window.focused_widget())"));
        assert!(source.contains("focused.is_ancestor(widget)"));
        assert!(!ensure.contains("main_widget.grab_focus()"));
    }

    #[cfg(test)]
    #[test]
    fn linux_creation_hides_and_attaches_inline_with_physical_ltr_bounds() {
        let source = include_str!("browser_tabs.rs");
        let creation = source
            .split("fn create_hidden_browser_tab_on_main_thread")
            .nth(1)
            .unwrap()
            .split("#[cfg(target_os = \"linux\")]\nasync fn create_hidden_browser_tab")
            .next()
            .unwrap();
        assert!(creation.contains(".add_child("));
        assert!(creation.contains("child.with_webview("));
        assert!(creation.contains("widget.hide()"));
        assert!(creation.contains("receiver.try_recv()"));
        assert!(!creation.contains(".recv()"));
        assert!(source.contains("builder.focused(false)"));
        assert!(source.contains("create_hidden_browser_tab(host_window, builder"));
        assert!(source.contains("positioner.set_direction(gtk::TextDirection::Ltr)"));
        assert!(source.contains("positioner.set_margin_start(x)"));
        assert!(source.contains("positioner.set_size_request(width, height)"));
        assert!(source.contains("overlay.set_overlay_pass_through(&positioner, true)"));
        assert!(source.contains("positioner.connect_size_allocate"));
        assert!(source.contains("overlay.set_overlay_pass_through(positioner, false)"));
        assert!(source.contains("positioner.parent_window()?"));
        assert!(source.contains("positioner.translate_coordinates(overlay, 0, 0)?"));
        assert!(source.contains("glib::idle_add_local_once"));
        assert!(source.contains("state.last_applied_bounds,"));
        assert!(source.contains("state.last_applied_bounds = Some(bounds)"));
        assert!(source.contains("if !is_visible || current_generation != expected_generation"));
        assert!(source.contains("window.set_pass_through(pass_through)"));
        assert!(source.contains("overlay.remove(&positioner)"));
    }

    #[cfg(test)]
    #[test]
    fn browser_positioner_hit_testing_waits_for_exact_physical_allocation() {
        let requested = (300, 120, 415, 200);
        let gtk_fixed_local_allocation = (0, 0, 415, 200);
        let stale_larger_allocation = (300, 120, 640, 400);
        let stale_rtl_mirrored_geometry = (385, 120, 415, 200);

        assert!(!browser_positioner_geometry_matches_request(
            gtk_fixed_local_allocation,
            requested
        ));
        assert!(!browser_positioner_geometry_matches_request(
            stale_larger_allocation,
            requested
        ));
        assert!(!browser_positioner_geometry_matches_request(
            stale_rtl_mirrored_geometry,
            requested
        ));
        assert!(browser_positioner_geometry_matches_request(
            requested, requested
        ));
        assert!(!browser_positioner_geometry_matches_request(
            (300, 120, 0, 200),
            (300, 120, 0, 200)
        ));
    }

    #[cfg(test)]
    #[test]
    fn browser_positioner_commit_ignores_stale_generations() {
        let old_bounds = (24, 16, 320, 180);
        let current_bounds = (300, 120, 415, 200);

        assert!(!browser_positioner_request_is_current(
            9,
            true,
            Some(current_bounds),
            None,
            8,
            old_bounds
        ));
        assert!(!browser_positioner_request_is_current(
            9,
            true,
            Some(old_bounds),
            None,
            9,
            current_bounds
        ));
        assert!(browser_positioner_request_is_current(
            9,
            true,
            Some(current_bounds),
            None,
            9,
            current_bounds
        ));
    }

    #[cfg(test)]
    #[test]
    fn browser_positioner_remap_revalidates_last_applied_but_not_hidden_tabs() {
        let bounds = (300, 120, 415, 200);

        assert_eq!(
            browser_positioner_commit_target(12, true, None, Some(bounds)),
            Some((12, bounds))
        );
        assert!(browser_positioner_request_is_current(
            12,
            true,
            None,
            Some(bounds),
            12,
            bounds
        ));

        // Explicit hide preserves the old rectangle for bookkeeping but blocks a remap commit.
        assert_eq!(
            browser_positioner_commit_target(13, false, None, Some(bounds)),
            None
        );
        assert!(!browser_positioner_request_is_current(
            13,
            false,
            None,
            Some(bounds),
            13,
            bounds
        ));

        let new_bounds = (24, 16, 320, 180);
        assert_eq!(
            browser_positioner_commit_target(14, true, Some(new_bounds), Some(bounds)),
            Some((14, new_bounds))
        );
    }

    #[cfg(test)]
    #[test]
    fn linux_resize_keeps_an_active_webview_mapped_until_geometry_commit() {
        let source = include_str!("browser_tabs.rs").replace("\r\n", "\n");
        let set_bounds = source
            .split("#[cfg(target_os = \"linux\")]\nasync fn set_child_bounds")
            .nth(1)
            .unwrap()
            .split("#[cfg(desktop)]\nfn isolated_profile_builder")
            .next()
            .unwrap();

        assert!(!set_bounds.contains("child_widget.hide()"));
        assert!(!set_bounds.contains("child_widget.show_all()"));
        assert!(set_bounds.contains("set_browser_child_input_pass_through(&child_widget, true)"));
        assert!(set_bounds.contains("schedule_browser_positioner_commit"));

        let commit = source
            .split("fn schedule_browser_positioner_commit")
            .nth(1)
            .unwrap()
            .split("#[cfg(target_os = \"linux\")]\nfn connect_browser_positioner_commit_signals")
            .next()
            .unwrap();
        let committed_position = commit
            .find("browser_positioner_geometry_matches_request(positioner_bounds, bounds)")
            .unwrap();
        let first_show = commit.find("child.show_all()").unwrap();
        assert!(committed_position < first_show);
    }

    #[cfg(test)]
    #[test]
    fn browser_bounds_are_clamped_to_the_real_viewport() {
        let viewport = BrowserBounds {
            x: -12.5,
            y: 4.25,
            width: 120.5,
            height: 80.5,
        };
        assert_eq!(
            browser_bounds_in_viewport(viewport, 100, 60).unwrap(),
            (0, 4, 100, 56)
        );

        let partial = BrowserBounds {
            x: 80.25,
            y: 45.5,
            width: 50.0,
            height: 30.0,
        };
        assert_eq!(
            browser_bounds_in_viewport(partial, 100, 60).unwrap(),
            (80, 45, 20, 15)
        );

        let outside = BrowserBounds {
            x: 101.0,
            y: 0.0,
            width: 10.0,
            height: 10.0,
        };
        assert!(browser_bounds_in_viewport(outside, 100, 60).is_err());
        assert!(browser_bounds_in_viewport(viewport, 0, 60).is_err());

        let lower_scale = BrowserBounds {
            x: 280.0,
            y: 220.0,
            width: 100.0,
            height: 80.0,
        };
        assert_eq!(
            browser_bounds_in_viewport(lower_scale, 320, 240).unwrap(),
            (280, 220, 40, 20)
        );
        let higher_scale = BrowserBounds {
            x: 2_300.0,
            y: 1_300.0,
            width: 400.0,
            height: 300.0,
        };
        assert_eq!(
            browser_bounds_in_viewport(higher_scale, 2_560, 1_600).unwrap(),
            (2_300, 1_300, 260, 300)
        );
    }
}
