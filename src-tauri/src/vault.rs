// file system access for the vault, every path is checked to stay inside the chosen folder
use crate::paths::{self, millis, normalize};
use crate::vault_catalog::{self, CatalogSnapshot};
use rayon::prelude::*;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::Duration;

const MAX_FILES: usize = 200_000;
const MAX_DEPTH: usize = 64;
const MAX_TEXT_BYTES: u64 = 32 * 1024 * 1024;
// a vault's name, long enough for any real one
const MAX_NAME: usize = 80;
pub const MAX_FILE_BYTES: u64 = 1024 * 1024 * 1024;
const TEMP_MARK: &str = ".morrow-tmp-";

struct Open {
    root: PathBuf,
    real_root: PathBuf,
    generation: u64,
    metadata_root: Option<cap_std::fs::Dir>,
    _watcher: Option<notify::RecommendedWatcher>,
}

static OPEN: Mutex<Option<Open>> = Mutex::new(None);
static SESSION_TRANSITION: Mutex<()> = Mutex::new(());
static SESSION_GENERATION: AtomicU64 = AtomicU64::new(0);
// size, modified time and hash of each file, so an unchanged file is not read again
type HashCache = HashMap<PathBuf, (u64, f64, String)>;
static HASHES: Mutex<Option<HashCache>> = Mutex::new(None);

#[cfg(test)]
use crate::vault_catalog::VaultFileActionStatus;
pub use crate::vault_catalog::{
    FilePageStatus, VaultFileAction, VaultFileActionResult, VaultFilePage, VaultFileRenameResult,
    VaultFileRenameStatus, VaultImageReadStatus, VaultMediaReadResult, VaultMediaReadStatus,
    VaultPdfReadStatus,
};

pub type Result<T> = std::result::Result<T, String>;

fn err(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn list_file() -> PathBuf {
    paths::data_dir().join("vaults.json")
}

#[derive(Default)]
struct VaultList {
    current: Option<String>,
    recent: Vec<(String, f64)>,
}

fn read_list() -> VaultList {
    let Some(raw) = paths::read_json(&list_file()) else {
        return VaultList::default();
    };
    let current = raw["current"]
        .as_str()
        .filter(|path| Path::new(path).is_absolute())
        .map(String::from);
    let recent = raw["recent"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let path = item["path"].as_str()?;
                    Path::new(path)
                        .is_absolute()
                        .then(|| (path.to_string(), item["openedAt"].as_f64().unwrap_or(0.0)))
                })
                .take(20)
                .collect()
        })
        .unwrap_or_default();
    VaultList { current, recent }
}

fn write_list(list: &VaultList) -> Result<()> {
    let recent: Vec<Value> = list
        .recent
        .iter()
        .map(|(path, at)| json!({ "path": path, "openedAt": at }))
        .collect();
    let body = serde_json::to_vec_pretty(&json!({ "current": list.current, "recent": recent }))
        .map_err(err)?;
    paths::write_atomic_plain(&list_file(), &body).map_err(err)
}

fn is_dir(path: &Path) -> bool {
    fs::metadata(path)
        .map(|info| info.is_dir())
        .unwrap_or(false)
}

fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

fn base_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

// the name a vault was given, kept in the vault so it travels with it, or else its folder's name. a folder
// called "vault" in every project would otherwise show the same name for each
fn display_name(root: &Path) -> String {
    paths::read_json(&root.join(".morrow").join("vault.json"))
        .and_then(|raw| {
            raw["name"]
                .as_str()
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(String::from)
        })
        .unwrap_or_else(|| base_name(root))
}

pub fn state() -> Value {
    let list = read_list();
    let recent: Vec<Value> = list
        .recent
        .iter()
        .map(|(path, _)| {
            json!({ "path": path, "name": display_name(Path::new(path)), "exists": is_dir(Path::new(path)) })
        })
        .collect();
    let current = list.current.filter(|path| is_dir(Path::new(path)));
    json!({ "current": current, "recent": recent })
}

pub fn select(dir: &str) -> Value {
    let path = Path::new(dir);
    if !path.is_absolute() {
        return json!({ "ok": false, "error": "Choose a folder." });
    }
    let resolved = normalize(path);
    if !is_dir(&resolved) {
        return json!({ "ok": false, "error": "That folder does not exist any more." });
    }
    if resolved.parent().is_none() || resolved == paths::home_dir() {
        return json!({
            "ok": false,
            "error": "Choose a folder of its own for your notes, not your whole drive or home folder."
        });
    }
    let text = resolved.to_string_lossy().into_owned();
    let mut list = read_list();
    list.current = Some(text.clone());
    list.recent.retain(|(path, _)| *path != text);
    list.recent.insert(0, (text, paths::now_ms() as f64));
    list.recent.truncate(20);
    match write_list(&list) {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

// the vaults in the order they were dragged into in settings, any left out keep their place after them
pub fn reorder(order: &[String]) -> Result<()> {
    let mut list = read_list();
    list.recent.sort_by_key(|(path, _)| {
        order
            .iter()
            .position(|item| item == path)
            .unwrap_or(usize::MAX)
    });
    write_list(&list)
}

pub fn forget(dir: &str) -> Result<()> {
    let mut list = read_list();
    list.recent.retain(|(path, _)| path != dir);
    if list.current.as_deref() == Some(dir) {
        list.current = None;
    }
    write_list(&list)
}

pub fn create_default() -> Result<String> {
    create_default_in(&paths::documents_dir())
}

// a new vault named Morrow, or Morrow 2 and so on when that is taken, in the given folder
pub fn create_default_in(documents: &Path) -> Result<String> {
    let mut candidate = documents.join("Morrow");
    let mut n = 2;
    while exists(&candidate) {
        candidate = documents.join(format!("Morrow {n}"));
        n += 1;
    }
    fs::create_dir_all(&candidate).map_err(err)?;
    Ok(candidate.to_string_lossy().into_owned())
}

pub fn chooser_start(start: Option<String>) -> PathBuf {
    start
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && is_dir(path))
        .unwrap_or_else(paths::documents_dir)
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_symlink() {
            let link = fs::read_link(entry.path())?;
            #[cfg(unix)]
            std::os::unix::fs::symlink(link, &target)?;
            #[cfg(windows)]
            {
                let _ = link;
            }
        } else if kind.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

// copies the open vault, history and all, into another folder such as a cloud app's, and returns the copy
pub fn copy_into(parent: &str) -> Value {
    let Some(root) = current() else {
        return json!({ "ok": false, "error": "No vault is open." });
    };
    let into = Path::new(parent);
    if !into.is_absolute() || !is_dir(into) {
        return json!({ "ok": false, "error": "That folder does not exist." });
    }
    let into = normalize(into);
    if paths::is_inside(&into, &root) {
        return json!({ "ok": false, "error": "Choose a folder outside this vault." });
    }
    let name = base_name(&root);
    let mut target = into.join(&name);
    let mut n = 2;
    while exists(&target) {
        target = into.join(format!("{name} {n}"));
        n += 1;
    }
    if let Err(error) = copy_tree(&root, &target) {
        let _ = fs::remove_dir_all(&target);
        return json!({ "ok": false, "error": format!("The vault could not be copied: {error}") });
    }
    json!({ "ok": true, "path": target.to_string_lossy() })
}

pub fn current() -> Option<PathBuf> {
    OPEN.lock().ok()?.as_ref().map(|open| open.root.clone())
}

fn roots() -> Result<(PathBuf, PathBuf)> {
    let guard = OPEN.lock().map_err(err)?;
    let open = guard.as_ref().ok_or("No vault is open.")?;
    Ok((open.root.clone(), open.real_root.clone()))
}

fn advance_session_generation() -> u64 {
    SESSION_GENERATION
        .fetch_add(1, Ordering::SeqCst)
        .wrapping_add(1)
}

pub fn session_generation() -> u64 {
    SESSION_GENERATION.load(Ordering::SeqCst)
}

pub fn open(dir: &str, on_changes: impl Fn(Vec<Value>) + Send + 'static) -> Result<u64> {
    let _transition = SESSION_TRANSITION.lock().map_err(err)?;
    let generation = advance_session_generation();
    *OPEN.lock().map_err(err)? = None;
    let root = normalize(Path::new(dir));
    let real_root = dunce::canonicalize(&root).map_err(err)?;
    let metadata_root = vault_catalog::open_root(&real_root).ok();
    let watcher = start_watching(&root, on_changes);
    *OPEN.lock().map_err(err)? = Some(Open {
        root,
        real_root,
        generation,
        metadata_root,
        _watcher: watcher,
    });
    Ok(generation)
}

pub fn close() {
    let _transition = SESSION_TRANSITION
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    advance_session_generation();
    if let Ok(mut open) = OPEN.lock() {
        *open = None;
    }
}

fn metadata_snapshot(generation: u64) -> std::result::Result<CatalogSnapshot, FilePageStatus> {
    let guard = OPEN.lock().map_err(|_| FilePageStatus::IoError)?;
    let Some(open) = guard.as_ref() else {
        return Err(FilePageStatus::Stale);
    };
    if session_generation() != generation || open.generation != generation {
        return Err(FilePageStatus::Stale);
    }
    let metadata_root = match open.metadata_root.as_ref() {
        Some(root) => Some(root.try_clone().map_err(|_| FilePageStatus::IoError)?),
        None => None,
    };
    Ok(CatalogSnapshot {
        real_root: open.real_root.clone(),
        generation: open.generation,
        metadata_root,
    })
}

pub fn list_metadata_page(
    generation: u64,
    directory: &str,
    cursor: Option<&str>,
    limit: Option<usize>,
) -> VaultFilePage {
    let snapshot = match metadata_snapshot(generation) {
        Ok(snapshot) => snapshot,
        Err(status) => {
            let actual_generation = session_generation();
            return vault_catalog::file_page(actual_generation, status, None);
        }
    };
    let page = vault_catalog::list_page(&snapshot, directory, cursor, limit);
    let actual_generation = session_generation();
    if actual_generation == generation {
        page
    } else {
        vault_catalog::file_page(actual_generation, FilePageStatus::Stale, None)
    }
}

pub fn rename_catalog_file(
    generation: u64,
    relative: &str,
    new_name: &str,
    expected_size: Option<u64>,
    expected_modified: Option<f64>,
    expected_identity: Option<&str>,
) -> VaultFileRenameResult {
    let actual_generation = session_generation();
    let stale = |generation| VaultFileRenameResult {
        generation,
        status: VaultFileRenameStatus::Stale,
        path: None,
    };
    let failed = |generation| VaultFileRenameResult {
        generation,
        status: VaultFileRenameStatus::Failed,
        path: None,
    };
    let _transition = match SESSION_TRANSITION.lock() {
        Ok(guard) => guard,
        Err(_) => return failed(actual_generation),
    };
    let actual_generation = session_generation();
    if actual_generation != generation {
        return stale(actual_generation);
    }
    let snapshot = match metadata_snapshot(generation) {
        Ok(snapshot) => snapshot,
        Err(FilePageStatus::Stale) => return stale(session_generation()),
        Err(status) => {
            let status = match status {
                FilePageStatus::NotFound => VaultFileRenameStatus::NotFound,
                FilePageStatus::Blocked => VaultFileRenameStatus::Blocked,
                FilePageStatus::Unavailable => VaultFileRenameStatus::Unavailable,
                _ => VaultFileRenameStatus::Failed,
            };
            return VaultFileRenameResult {
                generation: session_generation(),
                status,
                path: None,
            };
        }
    };
    let result = vault_catalog::rename_file(
        &snapshot,
        relative,
        new_name,
        expected_size,
        expected_modified,
        expected_identity,
    );
    if session_generation() == generation {
        result
    } else {
        stale(session_generation())
    }
}

pub fn read_catalog_image(
    generation: u64,
    relative: &str,
) -> std::result::Result<Vec<u8>, VaultImageReadStatus> {
    let _transition = SESSION_TRANSITION
        .lock()
        .map_err(|_| VaultImageReadStatus::Failed)?;
    if session_generation() != generation {
        return Err(VaultImageReadStatus::Stale);
    }
    let snapshot = metadata_snapshot(generation).map_err(|status| match status {
        FilePageStatus::NotFound => VaultImageReadStatus::NotFound,
        FilePageStatus::Blocked => VaultImageReadStatus::Blocked,
        FilePageStatus::Unavailable => VaultImageReadStatus::Unavailable,
        FilePageStatus::Stale => VaultImageReadStatus::Stale,
        FilePageStatus::IoError | FilePageStatus::Ready | FilePageStatus::Empty => {
            VaultImageReadStatus::Failed
        }
    })?;
    let bytes = vault_catalog::read_image(&snapshot, relative)?;
    if session_generation() != generation {
        return Err(VaultImageReadStatus::Stale);
    }
    Ok(bytes)
}

pub fn read_catalog_pdf(
    generation: u64,
    relative: &str,
) -> std::result::Result<Vec<u8>, VaultPdfReadStatus> {
    let _transition = SESSION_TRANSITION
        .lock()
        .map_err(|_| VaultPdfReadStatus::Failed)?;
    if session_generation() != generation {
        return Err(VaultPdfReadStatus::Stale);
    }
    let snapshot = metadata_snapshot(generation).map_err(|status| match status {
        FilePageStatus::NotFound => VaultPdfReadStatus::NotFound,
        FilePageStatus::Blocked => VaultPdfReadStatus::Blocked,
        FilePageStatus::Unavailable => VaultPdfReadStatus::Unavailable,
        FilePageStatus::Stale => VaultPdfReadStatus::Stale,
        FilePageStatus::IoError | FilePageStatus::Ready | FilePageStatus::Empty => {
            VaultPdfReadStatus::Failed
        }
    })?;
    let bytes = vault_catalog::read_pdf(&snapshot, relative)?;
    if session_generation() != generation {
        return Err(VaultPdfReadStatus::Stale);
    }
    Ok(bytes)
}

pub fn catalog_media_info(generation: u64, relative: &str) -> VaultMediaReadResult {
    let result = |generation, status, size| VaultMediaReadResult {
        generation,
        status,
        size,
    };
    let _transition = match SESSION_TRANSITION.lock() {
        Ok(guard) => guard,
        Err(_) => return result(session_generation(), VaultMediaReadStatus::Failed, None),
    };
    let actual_generation = session_generation();
    if actual_generation != generation {
        return result(actual_generation, VaultMediaReadStatus::Stale, None);
    }
    let snapshot = match metadata_snapshot(generation) {
        Ok(snapshot) => snapshot,
        Err(status) => return result(session_generation(), media_status_for_page(status), None),
    };
    let info = vault_catalog::media_info(&snapshot, relative);
    let actual_generation = session_generation();
    if actual_generation != generation {
        return result(actual_generation, VaultMediaReadStatus::Stale, None);
    }
    match info {
        Ok(size) => result(generation, VaultMediaReadStatus::Ready, Some(size)),
        Err(status) => result(generation, status, None),
    }
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum CatalogMediaTestIo {
    Metadata,
    Range,
}

#[cfg(target_os = "linux")]
pub(crate) fn catalog_media_snapshot(
    generation: u64,
) -> std::result::Result<CatalogSnapshot, VaultMediaReadStatus> {
    let _transition = SESSION_TRANSITION
        .lock()
        .map_err(|_| VaultMediaReadStatus::Failed)?;
    if session_generation() != generation {
        return Err(VaultMediaReadStatus::Stale);
    }
    metadata_snapshot(generation).map_err(media_status_for_page)
}

#[cfg(target_os = "linux")]
pub(crate) fn catalog_media_info_from_snapshot(
    snapshot: &CatalogSnapshot,
    generation: u64,
    relative: &str,
) -> VaultMediaReadResult {
    let result = |generation, status, size| VaultMediaReadResult {
        generation,
        status,
        size,
    };
    if snapshot.generation != generation || session_generation() != generation {
        return result(session_generation(), VaultMediaReadStatus::Stale, None);
    }
    let _test_io = wait_for_catalog_media_test_io(generation, CatalogMediaTestIo::Metadata);
    if session_generation() != generation {
        return result(session_generation(), VaultMediaReadStatus::Stale, None);
    }
    let info = vault_catalog::media_info(snapshot, relative);
    let actual_generation = session_generation();
    if actual_generation != generation {
        return result(actual_generation, VaultMediaReadStatus::Stale, None);
    }
    match info {
        Ok(size) => result(generation, VaultMediaReadStatus::Ready, Some(size)),
        Err(status) => result(generation, status, None),
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn read_catalog_media_range_from_snapshot(
    snapshot: &CatalogSnapshot,
    generation: u64,
    relative: &str,
    start: u64,
    end: u64,
) -> std::result::Result<(u64, Vec<u8>), VaultMediaReadStatus> {
    if snapshot.generation != generation || session_generation() != generation {
        return Err(VaultMediaReadStatus::Stale);
    }
    let _test_io = wait_for_catalog_media_test_io(generation, CatalogMediaTestIo::Range);
    if session_generation() != generation {
        return Err(VaultMediaReadStatus::Stale);
    }
    let result = vault_catalog::read_media_range(snapshot, relative, start, end);
    if session_generation() != generation {
        return Err(VaultMediaReadStatus::Stale);
    }
    result
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) struct CatalogMediaTestGate {
    pub(crate) generation: u64,
    pub(crate) io: CatalogMediaTestIo,
    pub(crate) entered: mpsc::Sender<()>,
    pub(crate) release: Mutex<mpsc::Receiver<()>>,
    pub(crate) finished: mpsc::Sender<()>,
}

#[cfg(all(test, target_os = "linux"))]
struct CatalogMediaTestIoGuard(Option<std::sync::Arc<CatalogMediaTestGate>>);

#[cfg(all(test, target_os = "linux"))]
impl Drop for CatalogMediaTestIoGuard {
    fn drop(&mut self) {
        if let Some(gate) = self.0.as_ref() {
            let _ = gate.finished.send(());
        }
    }
}

#[cfg(all(target_os = "linux", not(test)))]
type CatalogMediaTestIoGuard = ();

#[cfg(all(test, target_os = "linux"))]
static CATALOG_MEDIA_TEST_GATE: Mutex<Option<std::sync::Arc<CatalogMediaTestGate>>> =
    Mutex::new(None);

#[cfg(all(test, target_os = "linux"))]
pub(crate) fn install_catalog_media_test_gate(gate: Option<std::sync::Arc<CatalogMediaTestGate>>) {
    *CATALOG_MEDIA_TEST_GATE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = gate;
}

#[cfg(all(test, target_os = "linux"))]
fn wait_for_catalog_media_test_io(
    generation: u64,
    io: CatalogMediaTestIo,
) -> CatalogMediaTestIoGuard {
    let gate = CATALOG_MEDIA_TEST_GATE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    let Some(gate) = gate.filter(|gate| gate.generation == generation && gate.io == io) else {
        return CatalogMediaTestIoGuard(None);
    };
    let _ = gate.entered.send(());
    let _ = gate
        .release
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .recv();
    CatalogMediaTestIoGuard(Some(gate))
}

#[cfg(all(target_os = "linux", not(test)))]
fn wait_for_catalog_media_test_io(
    _generation: u64,
    _io: CatalogMediaTestIo,
) -> CatalogMediaTestIoGuard {
}

pub fn read_catalog_media_range(
    generation: u64,
    relative: &str,
    start: u64,
    end: u64,
) -> std::result::Result<(u64, Vec<u8>), VaultMediaReadStatus> {
    let _transition = SESSION_TRANSITION
        .lock()
        .map_err(|_| VaultMediaReadStatus::Failed)?;
    if session_generation() != generation {
        return Err(VaultMediaReadStatus::Stale);
    }
    let snapshot = metadata_snapshot(generation).map_err(media_status_for_page)?;
    let response = vault_catalog::read_media_range(&snapshot, relative, start, end)?;
    if session_generation() != generation {
        return Err(VaultMediaReadStatus::Stale);
    }
    Ok(response)
}

fn media_status_for_page(status: FilePageStatus) -> VaultMediaReadStatus {
    match status {
        FilePageStatus::NotFound => VaultMediaReadStatus::NotFound,
        FilePageStatus::Blocked => VaultMediaReadStatus::Blocked,
        FilePageStatus::Unavailable => VaultMediaReadStatus::Unavailable,
        FilePageStatus::Stale => VaultMediaReadStatus::Stale,
        FilePageStatus::IoError | FilePageStatus::Ready | FilePageStatus::Empty => {
            VaultMediaReadStatus::Failed
        }
    }
}

pub fn act_on_catalog_file(
    generation: u64,
    relative: &str,
    action: VaultFileAction,
    launch: impl FnOnce(&Path, VaultFileAction) -> io::Result<()>,
) -> VaultFileActionResult {
    act_on_catalog_file_with_application(generation, relative, action, None, |path, action, _| {
        launch(path, action)
    })
}

pub fn act_on_catalog_file_with_application(
    generation: u64,
    relative: &str,
    action: VaultFileAction,
    application_id: Option<&str>,
    launch: impl FnOnce(&Path, VaultFileAction, Option<&str>) -> io::Result<()>,
) -> VaultFileActionResult {
    let actual_generation = session_generation();
    let stale = |generation| VaultFileActionResult {
        generation,
        status: vault_catalog::VaultFileActionStatus::Stale,
    };
    let failed = |generation| VaultFileActionResult {
        generation,
        status: vault_catalog::VaultFileActionStatus::Failed,
    };
    let _transition = match SESSION_TRANSITION.lock() {
        Ok(guard) => guard,
        Err(_) => return failed(actual_generation),
    };
    let actual_generation = session_generation();
    if actual_generation != generation {
        return stale(actual_generation);
    }
    let snapshot = match metadata_snapshot(generation) {
        Ok(snapshot) => snapshot,
        Err(FilePageStatus::Stale) => return stale(session_generation()),
        Err(_) => return failed(session_generation()),
    };
    let result = vault_catalog::act_on_file_with_application(
        &snapshot,
        relative,
        action,
        application_id,
        launch,
    );
    let actual_generation = session_generation();
    if actual_generation == generation {
        result
    } else {
        stale(actual_generation)
    }
}

// a vault relative path to an absolute one, refusing anything that would leave the vault
pub fn resolve(relative: &str) -> Result<PathBuf> {
    let (root, _) = roots()?;
    resolve_in(&root, relative)
}

fn resolve_in(root: &Path, relative: &str) -> Result<PathBuf> {
    if relative.is_empty()
        || relative.len() > 4096
        || relative.contains('\0')
        || relative.contains('\\')
    {
        return Err("Invalid path.".into());
    }
    let candidate = Path::new(relative);
    if candidate.is_absolute() || candidate.has_root() || relative.starts_with('/') {
        return Err("Invalid path.".into());
    }
    let absolute = normalize(&root.join(candidate));
    if absolute != root && !absolute.starts_with(root) {
        return Err("That path is outside the vault.".into());
    }
    Ok(absolute)
}

// writes must not follow a link out of the vault
fn check_real(absolute: &Path) -> Result<()> {
    let (_, real_root) = roots()?;
    let mut dir = absolute.parent().map(Path::to_path_buf).unwrap_or_default();
    while !exists(&dir) {
        match dir.parent() {
            Some(parent) => dir = parent.to_path_buf(),
            None => break,
        }
    }
    let real = dunce::canonicalize(&dir).map_err(err)?;
    if real != real_root && !real.starts_with(&real_root) {
        return Err("That path is outside the vault.".into());
    }
    Ok(())
}

fn to_relative(root: &Path, absolute: &Path) -> String {
    absolute
        .strip_prefix(root)
        .map(|rest| {
            rest.components()
                .map(|part| part.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/")
        })
        .unwrap_or_default()
}

fn is_hidden(relative: &str) -> bool {
    relative
        .split('/')
        .enumerate()
        .any(|(index, part)| part.starts_with('.') && !(index == 0 && part == ".trash"))
}

fn is_page(relative: &str) -> bool {
    let lower = relative.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".canvas")
}

fn birth(info: &fs::Metadata) -> f64 {
    let created = millis(info.created());
    if created > 0.0 {
        created
    } else {
        millis(info.modified())
    }
}

pub fn scan() -> Result<Value> {
    let (root, _) = roots()?;
    let mut pages: Vec<(PathBuf, String)> = Vec::new();
    let mut folders: Vec<Value> = Vec::new();
    let mut others: Vec<String> = Vec::new();
    let mut count = 0usize;
    let mut stack = vec![(root.clone(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        if depth > MAX_DEPTH || count > MAX_FILES {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            count += 1;
            if count > MAX_FILES {
                break;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let absolute = entry.path();
            let relative = to_relative(&root, &absolute);
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if name.contains(TEMP_MARK) || kind.is_symlink() || is_hidden(&relative) {
                continue;
            }
            if kind.is_dir() {
                let mtime = fs::metadata(&absolute)
                    .map(|info| millis(info.modified()))
                    .unwrap_or(0.0);
                let empty = fs::read_dir(&absolute)
                    .map(|mut items| items.next().is_none())
                    .unwrap_or(false);
                folders.push(json!({ "path": relative, "mtime": mtime, "empty": empty }));
                stack.push((absolute, depth + 1));
            } else if kind.is_file() {
                if is_page(&relative) {
                    pages.push((absolute, relative));
                } else {
                    others.push(relative);
                }
            }
        }
    }
    // pages are read many at a time, which is far quicker than one by one on every kind of disk
    let read: Vec<std::result::Result<Value, String>> = pages
        .into_par_iter()
        .filter_map(|(absolute, relative)| {
            let Ok(info) = fs::metadata(&absolute) else {
                return Some(Err(relative));
            };
            if info.len() > MAX_TEXT_BYTES {
                return Some(Err(relative));
            }
            let text = fs::read(&absolute).ok()?;
            Some(Ok(json!({
                "path": relative,
                "text": String::from_utf8_lossy(&text),
                "mtime": millis(info.modified()),
                "birthtime": birth(&info),
            })))
        })
        .collect();
    let mut files = Vec::with_capacity(read.len());
    for item in read {
        match item {
            Ok(file) => files.push(file),
            Err(relative) => others.push(relative),
        }
    }
    let json_at = |relative: &str| paths::read_json(&root.join(relative)).unwrap_or(Value::Null);
    Ok(json!({
        "files": files,
        "folders": folders,
        "others": others,
        "registry": json_at(".morrow/workspace.json"),
        "recent": json_at(".morrow/recent.json"),
    }))
}

fn read_text_or_none(absolute: &Path) -> Result<Option<String>> {
    match fs::read(absolute) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(err(error)),
    }
}

fn random_hex(len: usize) -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    (0..len)
        .map(|_| format!("{:x}", rng.gen_range(0..16)))
        .collect()
}

// writes beside the target first, so a crash never leaves half a file
fn write_atomic(absolute: &Path, data: &[u8]) -> Result<()> {
    check_real(absolute)?;
    let parent = absolute.parent().ok_or("Invalid path.")?;
    fs::create_dir_all(parent).map_err(err)?;
    let temp = parent.join(format!("{TEMP_MARK}{}", random_hex(12)));
    fs::write(&temp, data).map_err(err)?;
    fs::rename(&temp, absolute).map_err(|error| {
        let _ = fs::remove_file(&temp);
        err(error)
    })
}

fn some<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultOpGuard {
    pub path: String,
    // Missing is invalid; null expects the guarded path to be absent.
    #[serde(default, deserialize_with = "some")]
    pub expect: Option<Option<String>>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum VaultOp {
    Check {
        path: String,
        // Missing is invalid; null expects an absent file, like write's explicit expectation.
        #[serde(default, deserialize_with = "some")]
        expect: Option<Option<String>>,
    },
    Write {
        path: String,
        text: String,
        // missing means write whatever is there, null means only when there is no file yet
        #[serde(default, deserialize_with = "some")]
        expect: Option<Option<String>>,
        // Row-move recovery rechecks these at the mutation boundary. Missing leaves other writes unchanged.
        #[serde(default)]
        guards: Option<Vec<VaultOpGuard>>,
    },
    Rename {
        from: String,
        to: String,
        #[serde(default)]
        optional: bool,
        #[serde(default)]
        guards: Option<Vec<VaultOpGuard>>,
    },
    Remove {
        path: String,
    },
    Rmdir {
        path: String,
    },
    Delete {
        path: String,
        #[serde(default)]
        guards: Option<Vec<VaultOpGuard>>,
    },
}

fn failed(code: &str, message: impl Into<String>) -> Value {
    json!({ "ok": false, "code": code, "message": message.into() })
}

fn apply_one(op: VaultOp) -> Result<Value> {
    match op {
        VaultOp::Check { path, expect } => {
            let absolute = resolve(&path)?;
            let expect =
                expect.ok_or_else(|| "Check operations need expected contents.".to_string())?;
            return check_path(&path, &absolute, expect);
        }
        VaultOp::Write {
            path,
            text,
            expect,
            guards,
        } => {
            let absolute = resolve(&path)?;
            if let Some(conflict) = check_mutation_guards(guards.as_deref(), &[&path])? {
                return Ok(conflict);
            }
            if let Some(expect) = expect {
                let current = read_text_or_none(&absolute)?;
                if current != expect {
                    return Ok(json!({
                        "ok": false,
                        "code": "conflict",
                        "message": format!("{path} changed on disk."),
                        "current": current,
                    }));
                }
            }
            write_atomic(&absolute, text.as_bytes())?;
        }
        VaultOp::Rename {
            from: from_rel,
            to: to_rel,
            optional,
            guards,
        } => {
            let from = resolve(&from_rel)?;
            let to = resolve(&to_rel)?;
            if let Some(conflict) = check_mutation_guards(guards.as_deref(), &[&from_rel, &to_rel])?
            {
                return Ok(conflict);
            }
            if !exists(&from) {
                return Ok(if optional {
                    json!({ "ok": true })
                } else {
                    failed("error", format!("{from_rel} is missing."))
                });
            }
            let case_only =
                from.to_string_lossy().to_lowercase() == to.to_string_lossy().to_lowercase();
            if !case_only && exists(&to) {
                return Ok(failed("exists", format!("{to_rel} already exists.")));
            }
            check_real(&from)?;
            check_real(&to)?;
            if let Some(parent) = to.parent() {
                fs::create_dir_all(parent).map_err(err)?;
            }
            fs::rename(&from, &to).map_err(err)?;
        }
        VaultOp::Remove { path } => {
            let absolute = resolve(&path)?;
            if !exists(&absolute) {
                return Ok(json!({ "ok": true }));
            }
            check_real(&absolute)?;
            // phones have no system trash, there the vault's own deleted folder keeps it
            #[cfg(desktop)]
            let trashed = trash::delete(&absolute).is_ok();
            #[cfg(mobile)]
            let trashed = false;
            if !trashed {
                // without a system trash the file is kept in the vault's own deleted folder instead
                let (root, _) = roots()?;
                let keep = root.join(".morrow").join("deleted").join(format!(
                    "{}-{}",
                    paths::now_ms(),
                    base_name(&absolute)
                ));
                fs::create_dir_all(keep.parent().unwrap_or(&root)).map_err(err)?;
                fs::rename(&absolute, &keep).map_err(err)?;
            }
        }
        VaultOp::Delete { path, guards } => {
            // only morrow's own bookkeeping is ever deleted outright, pages always go to the trash
            if !path.starts_with(".morrow/") {
                return Ok(failed("error", "Only Morrow files can be deleted."));
            }
            if let Some(conflict) = check_mutation_guards(guards.as_deref(), &[&path])? {
                return Ok(conflict);
            }
            let absolute = resolve(&path)?;
            match fs::remove_file(&absolute) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                    return Err(err(error))
                }
                _ => {}
            }
        }
        VaultOp::Rmdir { path } => {
            // folders that still hold something stay
            let _ = fs::remove_dir(resolve(&path)?);
        }
    }
    Ok(json!({ "ok": true }))
}

/// Guarded row-move operations reject internal aliases as well as links outside the vault.
/// Other operations omit guards and keep their existing path behavior.
fn check_guarded_real_path(relative: &str) -> Result<()> {
    let (root, real_root) = roots()?;
    let absolute = resolve_in(&root, relative)?;
    let mut existing = absolute.clone();
    while fs::symlink_metadata(&existing).is_err() {
        existing = existing
            .parent()
            .ok_or_else(|| "Invalid guarded path.".to_string())?
            .to_path_buf();
    }
    let actual = dunce::canonicalize(&existing).map_err(err)?;
    let relative_existing = existing
        .strip_prefix(&root)
        .map_err(|_| "A guarded path is outside the vault.".to_string())?;
    let expected = normalize(&real_root.join(relative_existing));
    if actual != expected {
        return Err("A guarded row-move path resolves through an internal link or alias.".into());
    }
    Ok(())
}

fn check_mutation_guards(
    guards: Option<&[VaultOpGuard]>,
    affected_paths: &[&str],
) -> Result<Option<Value>> {
    let Some(guards) = guards else {
        return Ok(None);
    };
    for path in affected_paths {
        check_guarded_real_path(path)?;
    }
    for guard in guards {
        let expect = guard
            .expect
            .as_ref()
            .ok_or_else(|| "Guarded operations need expected contents.".to_string())?;
        check_guarded_real_path(&guard.path)?;
        let absolute = resolve(&guard.path)?;
        let current = read_text_or_none(&absolute)?;
        if &current != expect {
            return Ok(Some(json!({
                "ok": false,
                "code": "conflict",
                "message": format!("{} changed on disk.", guard.path),
                "current": current,
            })));
        }
    }
    Ok(None)
}

fn check_path(relative: &str, absolute: &Path, expect: Option<String>) -> Result<Value> {
    let current = read_text_or_none(absolute)?;
    if current != expect {
        return Ok(json!({
            "ok": false,
            "code": "conflict",
            "message": format!("{relative} changed on disk."),
            "current": current,
        }));
    }
    Ok(json!({ "ok": true }))
}

pub fn apply(ops: Value) -> Vec<Value> {
    let Value::Array(ops) = ops else {
        return vec![failed("error", "Invalid operations.")];
    };
    let mut results = Vec::new();
    for raw in ops {
        let result = match serde_json::from_value::<VaultOp>(raw) {
            Ok(op) => apply_one(op).unwrap_or_else(|error| failed("error", error)),
            Err(_) => failed("error", "Unknown operation."),
        };
        let ok = result["ok"].as_bool() == Some(true);
        results.push(result);
        if !ok {
            break;
        }
    }
    results
}

pub fn read_text(relative: &str) -> Result<Option<String>> {
    read_text_or_none(&resolve(relative)?)
}

pub fn read_bytes(relative: &str) -> Option<Vec<u8>> {
    let absolute = resolve(relative).ok()?;
    let info = fs::metadata(&absolute).ok()?;
    if !info.is_file() || info.len() > MAX_FILE_BYTES {
        return None;
    }
    fs::read(absolute).ok()
}

pub fn create_file(relative: &str, data: &[u8]) -> Result<()> {
    let absolute = resolve(relative)?;
    if exists(&absolute) {
        return Err("A file with that name already exists.".into());
    }
    write_atomic(&absolute, data)
}

// a file the person changed in morrow, such as a pdf they highlighted, written over the one that is there.
// it must still be there, so a file deleted or moved elsewhere in the meantime is never made again
pub fn replace_file(relative: &str, data: &[u8]) -> Result<()> {
    let absolute = resolve(relative)?;
    if !absolute.is_file() {
        return Err("The file is no longer there.".into());
    }
    write_atomic(&absolute, data)
}

pub fn path_exists(relative: &str) -> Result<bool> {
    Ok(exists(&resolve(relative)?))
}

pub fn list(relative: &str) -> Result<Vec<Value>> {
    let (root, _) = roots()?;
    let dir = resolve_in(&root, relative)?;
    let mut result = Vec::new();
    let mut stack = vec![(dir, 0usize)];
    while let Some((current, depth)) = stack.pop() {
        if depth > 16 {
            continue;
        }
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if entry.file_name().to_string_lossy().contains(TEMP_MARK) || kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                stack.push((entry.path(), depth + 1));
            } else if kind.is_file() {
                if let Ok(info) = entry.metadata() {
                    result.push(json!({
                        "path": to_relative(&root, &entry.path()),
                        "size": info.len(),
                        "mtime": millis(info.modified()),
                    }));
                }
            }
        }
    }
    Ok(result)
}

// ---- for sync between computers

// files every computer shares: pages, attachments, the trash and the shared part of morrow's bookkeeping
pub fn is_synced_path(relative: &str) -> bool {
    if relative.is_empty() || relative.contains(TEMP_MARK) || relative.contains(".morrow-move-") {
        return false;
    }
    // what the vault keeps about itself goes to the other computers too: page order, flashcard progress,
    // the types picked for properties, tag colours, the sidebar's own sections and the calendars shown with
    // the tasks
    if matches!(
        relative,
        ".morrow/workspace.json"
            | ".morrow/review.json"
            | ".morrow/property-types.json"
            | ".morrow/tag-colors.json"
            | ".morrow/sidebar-sections.json"
            | ".morrow/calendars.json"
    ) || relative.starts_with(".morrow/emoji/")
    {
        return true;
    }
    !is_hidden(relative)
}

fn hash_file(absolute: &Path, size: u64, mtime: f64) -> Option<String> {
    let mut guard = HASHES.lock().ok()?;
    let cache = guard.get_or_insert_with(HashMap::new);
    if let Some((cached_size, cached_mtime, hash)) = cache.get(absolute) {
        if *cached_size == size && *cached_mtime == mtime {
            return Some(hash.clone());
        }
    }
    let data = fs::read(absolute).ok()?;
    let hash = hex(&Sha256::digest(&data));
    cache.insert(absolute.to_path_buf(), (size, mtime, hash.clone()));
    Some(hash)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

// every synced file in the open vault with a hash of its bytes
pub fn manifest() -> Result<serde_json::Map<String, Value>> {
    let (root, _) = roots()?;
    let mut manifest = serde_json::Map::new();
    let mut count = 0usize;
    let mut stack = vec![(root.clone(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        if depth > MAX_DEPTH || count > MAX_FILES {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            count += 1;
            let absolute = entry.path();
            let relative = to_relative(&root, &absolute);
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                if is_synced_path(&relative) || relative == ".morrow" {
                    stack.push((absolute, depth + 1));
                }
            } else if kind.is_file() && is_synced_path(&relative) {
                let Ok(info) = entry.metadata() else { continue };
                if info.len() > MAX_FILE_BYTES {
                    continue;
                }
                if let Some(hash) = hash_file(&absolute, info.len(), millis(info.modified())) {
                    manifest.insert(relative, Value::String(hash));
                }
            }
        }
    }
    Ok(manifest)
}

pub fn synced_file_base64(relative: &str) -> Option<String> {
    use base64::Engine;
    if !is_synced_path(relative) {
        return None;
    }
    read_bytes(relative).map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes))
}

// writes a file that came from another computer, only when this computer's copy is still the one the plan saw
pub fn write_synced(relative: &str, data: &str, expect: Option<String>) -> Result<Value> {
    use base64::Engine;
    if !is_synced_path(relative) {
        return Ok(failed("error", "Invalid file."));
    }
    let absolute = resolve(relative)?;
    let current = fs::read(&absolute)
        .ok()
        .map(|bytes| hex(&Sha256::digest(&bytes)));
    if current != expect {
        return Ok(json!({
            "ok": false,
            "code": "conflict",
            "message": format!("{relative} changed meanwhile."),
            "current": null,
        }));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(err)?;
    write_atomic(&absolute, &bytes)?;
    Ok(json!({ "ok": true }))
}

fn valid_id(id: &str) -> bool {
    (8..=64).contains(&id.len())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

// each vault has an id, so two computers only sync folders that are copies of the same vault
pub fn identity() -> Result<Value> {
    let (root, _) = roots()?;
    let file = root.join(".morrow").join("vault.json");
    let name = display_name(&root);
    if let Some(id) = paths::read_json(&file).and_then(|raw| raw["id"].as_str().map(String::from)) {
        if valid_id(&id) {
            return Ok(json!({ "id": id, "name": name }));
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    let body = format!(
        "{}\n",
        serde_json::to_string_pretty(&json!({ "version": 1, "id": id })).map_err(err)?
    );
    write_atomic(&file, body.as_bytes())?;
    Ok(json!({ "id": id, "name": name }))
}

// names the open vault, an empty name or the folder's own name goes back to the folder's name
pub fn rename(name: &str) -> Result<Value> {
    let (root, _) = roots()?;
    // the id is made first, so the file the name is kept in always has one
    identity()?;
    let file = root.join(".morrow").join("vault.json");
    let mut raw = paths::read_json(&file)
        .filter(Value::is_object)
        .ok_or("The vault's settings could not be read.")?;
    let name: String = name.trim().chars().take(MAX_NAME).collect();
    if name.is_empty() || name == base_name(&root) {
        if let Some(fields) = raw.as_object_mut() {
            fields.remove("name");
        }
    } else {
        raw["name"] = json!(name);
    }
    let body = format!("{}\n", serde_json::to_string_pretty(&raw).map_err(err)?);
    write_atomic(&file, body.as_bytes())?;
    Ok(json!({ "name": display_name(&root) }))
}

// prepares an empty folder to become a copy of a vault on another computer
pub fn prepare_copy(dir: &str, vault_id: &str) -> Value {
    let path = Path::new(dir);
    if !path.is_absolute() || !valid_id(vault_id) {
        return json!({ "ok": false, "error": "Invalid folder." });
    }
    let Ok(entries) = fs::read_dir(path) else {
        return json!({ "ok": false, "error": "That folder does not exist." });
    };
    if entries
        .flatten()
        .any(|entry| !entry.file_name().to_string_lossy().starts_with('.'))
    {
        return json!({ "ok": false, "error": "Choose an empty folder for the copy." });
    }
    let body = format!("{}\n", json!({ "version": 1, "id": vault_id }));
    match paths::write_atomic_plain(&path.join(".morrow").join("vault.json"), body.as_bytes()) {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error.to_string() }),
    }
}

pub fn read_sync_base(peer_id: &str) -> Value {
    let Some(root) = current().filter(|_| valid_id(peer_id)) else {
        return json!({});
    };
    paths::read_json(
        &root
            .join(".morrow")
            .join("sync")
            .join(format!("{peer_id}.json")),
    )
    .map(|raw| raw["files"].clone())
    .filter(Value::is_object)
    .unwrap_or_else(|| json!({}))
}

pub fn write_sync_base(peer_id: &str, files: Value) -> Result<()> {
    let Some(root) = current().filter(|_| valid_id(peer_id) && files.is_object()) else {
        return Ok(());
    };
    let body = json!({ "version": 1, "files": files }).to_string();
    write_atomic(
        &root
            .join(".morrow")
            .join("sync")
            .join(format!("{peer_id}.json")),
        body.as_bytes(),
    )
}

fn extension(path: &str) -> String {
    Path::new(path)
        .extension()
        .map(|ext| ext.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

// pictures, sound, video and pdfs open in the app the system uses for them. nothing that could run as a
// program is ever opened this way, whatever is in the vault
pub fn openable(path: &str) -> bool {
    matches!(
        extension(path).as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "avif"
            | "bmp"
            | "svg"
            | "ico"
            | "tif"
            | "tiff"
            | "heic"
            | "mp3"
            | "m4a"
            | "wav"
            | "ogg"
            | "oga"
            | "flac"
            | "aac"
            | "opus"
            | "mp4"
            | "m4v"
            | "webm"
            | "mov"
            | "mkv"
            | "pdf"
    )
}

// documents a link in a page can open straight away. anything else, a program above all, is only shown in
// its folder, so a link can never run something
fn openable_document(path: &str) -> bool {
    matches!(
        extension(path).as_str(),
        "txt"
            | "md"
            | "markdown"
            | "csv"
            | "rtf"
            | "doc"
            | "docx"
            | "xls"
            | "xlsx"
            | "ppt"
            | "pptx"
            | "odt"
            | "ods"
            | "odp"
            | "epub"
            | "htm"
            | "html"
            | "json"
            | "xml"
            | "zip"
            | "7z"
            | "rar"
            | "tar"
            | "gz"
    )
}

pub enum LinkAction {
    Open(PathBuf),
    Reveal(PathBuf),
}

// a link to a file or folder on the computer: file:// addresses, paths from the home folder or a drive, and
// paths relative to the page the link is in, like ../Reading/paper.pdf
pub fn local_link(href: &str, page_path: Option<&str>) -> Option<LinkAction> {
    let value = href.trim();
    if value.is_empty() {
        return None;
    }
    let target = if value.to_ascii_lowercase().starts_with("file:") {
        url::Url::parse(value).ok()?.to_file_path().ok()?
    } else {
        let decoded = percent_encoding::percent_decode_str(value)
            .decode_utf8()
            .ok()?
            .into_owned();
        if let Some(rest) = decoded
            .strip_prefix("~/")
            .or_else(|| decoded.strip_prefix("~\\"))
        {
            paths::home_dir().join(rest)
        } else if Path::new(&decoded).is_absolute() {
            PathBuf::from(decoded)
        } else {
            let (root, _) = roots().ok()?;
            let from = match page_path.filter(|path| !path.is_empty()) {
                Some(page) => resolve_in(&root, page).ok()?.parent()?.to_path_buf(),
                None => root,
            };
            normalize(&from.join(decoded))
        }
    };
    let info = fs::metadata(&target).ok()?;
    let text = target.to_string_lossy();
    if info.is_dir() || openable(&text) || openable_document(&text) {
        Some(LinkAction::Open(target))
    } else {
        Some(LinkAction::Reveal(target))
    }
}

// the absolute path of a vault file for the file protocol, None when it is outside the vault
pub fn file_path(relative: &str) -> Option<PathBuf> {
    resolve(relative).ok()
}

// changes are gathered for a moment, then each path is looked at once
fn start_watching(
    root: &Path,
    on_changes: impl Fn(Vec<Value>) + Send + 'static,
) -> Option<notify::RecommendedWatcher> {
    use notify::{RecursiveMode, Watcher};
    let (send, receive) = mpsc::channel::<PathBuf>();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if let Ok(event) = event {
            for path in event.paths {
                let _ = send.send(path);
            }
        }
    })
    .ok()?;
    watcher.watch(root, RecursiveMode::Recursive).ok()?;
    let root = root.to_path_buf();
    std::thread::spawn(move || loop {
        // the channel closes when the watcher is dropped, which ends this thread
        let Ok(first) = receive.recv() else { return };
        let mut pending: HashSet<PathBuf> = HashSet::from([first]);
        while let Ok(more) = receive.recv_timeout(Duration::from_millis(150)) {
            pending.insert(more);
        }
        let mut changes = Vec::new();
        for absolute in pending {
            let relative = to_relative(&root, &absolute);
            if relative.is_empty() || relative.contains(TEMP_MARK) || is_hidden(&relative) {
                continue;
            }
            describe(&root, &absolute, &relative, &mut changes, 0);
        }
        if !changes.is_empty() {
            on_changes(changes);
        }
    });
    Some(watcher)
}

fn describe(root: &Path, absolute: &Path, relative: &str, changes: &mut Vec<Value>, depth: usize) {
    let Ok(info) = fs::symlink_metadata(absolute) else {
        let page = is_page(relative);
        changes.push(json!({
            "path": relative,
            "text": null,
            "mtime": paths::now_ms(),
            "birthtime": 0,
            "dir": !page,
            "other": !page,
        }));
        return;
    };
    if info.file_type().is_symlink() {
        return;
    }
    if info.is_dir() {
        // a folder moved in from elsewhere arrives as one event, its contents are reported one by one
        if depth > 16 {
            return;
        }
        let Ok(entries) = fs::read_dir(absolute) else {
            return;
        };
        for entry in entries.flatten() {
            let child = entry.path();
            let child_relative = to_relative(root, &child);
            if entry.file_name().to_string_lossy().contains(TEMP_MARK) || is_hidden(&child_relative)
            {
                continue;
            }
            describe(root, &child, &child_relative, changes, depth + 1);
        }
    } else if info.is_file() {
        let mtime = millis(info.modified());
        let birthtime = birth(&info);
        if !is_page(relative) {
            changes.push(json!({ "path": relative, "text": "", "mtime": mtime, "birthtime": birthtime, "other": true }));
        } else if info.len() <= MAX_TEXT_BYTES {
            if let Ok(bytes) = fs::read(absolute) {
                changes.push(json!({
                    "path": relative,
                    "text": String::from_utf8_lossy(&bytes),
                    "mtime": mtime,
                    "birthtime": birthtime,
                }));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static SESSION_TESTS: Mutex<()> = Mutex::new(());

    fn session_guard() -> std::sync::MutexGuard<'static, ()> {
        SESSION_TESTS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    #[test]
    fn paths_stay_inside_the_vault() {
        let root = Path::new("/notes");
        assert_eq!(
            resolve_in(root, "a/b.md").unwrap(),
            Path::new("/notes/a/b.md")
        );
        assert!(resolve_in(root, "../etc/passwd").is_err());
        assert!(resolve_in(root, "a/../../x").is_err());
        assert!(resolve_in(root, "/etc/passwd").is_err());
        assert!(resolve_in(root, "a\\b").is_err());
        assert!(resolve_in(root, "").is_err());
        assert_eq!(
            resolve_in(root, "a/../b.md").unwrap(),
            Path::new("/notes/b.md")
        );
    }

    #[test]
    fn hidden_and_synced_paths() {
        assert!(is_hidden(".morrow/history/x.json"));
        assert!(!is_hidden(".trash/Old.md"));
        assert!(is_hidden("a/.trash/x"));
        assert!(is_synced_path(".morrow/workspace.json"));
        assert!(!is_synced_path(".morrow/recent.json"));
        assert!(is_synced_path(".morrow/tag-colors.json"));
        assert!(is_synced_path(".morrow/sidebar-sections.json"));
        assert!(is_synced_path(".morrow/calendars.json"));
        assert!(is_synced_path(".morrow/emoji/party_cat.png"));
        assert!(is_synced_path("Notes/Page.md"));
    }

    #[test]
    fn ops_keep_undefined_and_null_apart() {
        let missing: VaultOp =
            serde_json::from_value(json!({ "op": "write", "path": "a.md", "text": "" })).unwrap();
        let null: VaultOp = serde_json::from_value(
            json!({ "op": "write", "path": "a.md", "text": "", "expect": null }),
        )
        .unwrap();
        assert!(matches!(missing, VaultOp::Write { expect: None, .. }));
        assert!(matches!(
            null,
            VaultOp::Write {
                expect: Some(None),
                ..
            }
        ));

        let check_missing: VaultOp =
            serde_json::from_value(json!({ "op": "check", "path": "a.md" })).unwrap();
        let check_null: VaultOp = serde_json::from_value(json!({
            "op": "check",
            "path": "a.md",
            "expect": null
        }))
        .unwrap();
        assert!(matches!(check_missing, VaultOp::Check { expect: None, .. }));
        assert!(matches!(
            check_null,
            VaultOp::Check {
                expect: Some(None),
                ..
            }
        ));
    }

    #[test]
    fn check_ops_compare_existing_and_missing_files_without_mutating_them() {
        let root = std::env::temp_dir().join(format!("morrow-check-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let existing = root.join("workspace.json");
        let missing = root.join("recent.json");
        let original = "{\n  \"pages\": {}\n}\n";
        fs::write(&existing, original).unwrap();
        let before = fs::read(&existing).unwrap();

        assert_eq!(
            check_path(
                ".morrow/workspace.json",
                &existing,
                Some(original.to_string())
            )
            .unwrap(),
            json!({ "ok": true }),
        );
        let mismatch = check_path(
            ".morrow/workspace.json",
            &existing,
            Some("stale".to_string()),
        )
        .unwrap();
        assert_eq!(mismatch["code"], "conflict");
        assert_eq!(mismatch["current"], original);
        assert_eq!(
            check_path(".morrow/recent.json", &missing, None).unwrap(),
            json!({ "ok": true })
        );
        let missing_mismatch = check_path(
            ".morrow/recent.json",
            &missing,
            Some("expected".to_string()),
        )
        .unwrap();
        assert_eq!(missing_mismatch["code"], "conflict");
        assert!(missing_mismatch["current"].is_null());

        assert_eq!(fs::read(&existing).unwrap(), before);
        assert!(!missing.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn guarded_write_rechecks_database_at_the_mutation_boundary_and_stops_later_ops() {
        let _session = session_guard();
        let root = std::env::temp_dir().join(format!("morrow-guard-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join(".morrow")).unwrap();
        fs::create_dir_all(root.join("Destination")).unwrap();
        let row = root.join("Destination/Row.md");
        let database = root.join("Destination.md");
        let registry = root.join(".morrow/workspace.json");
        fs::write(&row, "row-before").unwrap();
        fs::write(&database, "database-external").unwrap();
        fs::write(&registry, "registry-before").unwrap();

        let real_root = dunce::canonicalize(&root).unwrap();
        let generation = session_generation();
        let metadata_root = vault_catalog::open_root(&real_root).ok();
        let prior = OPEN.lock().unwrap().take();
        *OPEN.lock().unwrap() = Some(Open {
            root: root.clone(),
            real_root,
            generation,
            metadata_root,
            _watcher: None,
        });
        let results = apply(json!([
            {
                "op": "write",
                "path": "Destination/Row.md",
                "text": "row-after",
                "expect": "row-before",
                "guards": [
                    { "path": "Destination.md", "expect": "database-before" },
                    { "path": "Destination/Row.md", "expect": "row-before" }
                ]
            },
            {
                "op": "write",
                "path": ".morrow/workspace.json",
                "text": "registry-after",
                "expect": "registry-before"
            }
        ]));
        let row_after = fs::read_to_string(&row).unwrap();
        let registry_after = fs::read_to_string(&registry).unwrap();
        close();
        *OPEN.lock().unwrap() = prior;

        assert_eq!(results.len(), 1);
        assert_eq!(results[0]["code"], "conflict");
        assert_eq!(row_after, "row-before");
        assert_eq!(registry_after, "registry-before");
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn guarded_paths_reject_windows_trailing_dot_aliases() {
        let _session = session_guard();
        let root = std::env::temp_dir().join(format!("morrow-path-guard-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("Source")).unwrap();
        let real_root = dunce::canonicalize(&root).unwrap();
        let generation = session_generation();
        let metadata_root = vault_catalog::open_root(&real_root).ok();
        let prior = OPEN.lock().unwrap().take();
        *OPEN.lock().unwrap() = Some(Open {
            root: root.clone(),
            real_root,
            generation,
            metadata_root,
            _watcher: None,
        });
        let result = check_guarded_real_path("Source./Row.md");
        close();
        *OPEN.lock().unwrap() = prior;

        assert!(result.is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn catalog_generation_rejects_a_to_b_to_a_paths_and_cursors_from_the_first_session() {
        let _session = session_guard();
        let parent =
            std::env::temp_dir().join(format!("morrow-catalog-session-{}", uuid::Uuid::new_v4()));
        let first_root = parent.join("vault-a");
        let second_root = parent.join("vault-b");
        fs::create_dir_all(&first_root).unwrap();
        fs::create_dir_all(&second_root).unwrap();
        fs::write(first_root.join("a-1.bin"), b"first").unwrap();
        fs::write(first_root.join("a-2.bin"), b"second").unwrap();
        fs::write(second_root.join("b.bin"), b"other vault").unwrap();

        let first_generation = open(&first_root.to_string_lossy(), |_| {}).unwrap();
        let first_page = list_metadata_page(first_generation, "", None, Some(1));
        assert_eq!(first_page.status, FilePageStatus::Ready);
        let first_cursor = first_page.next_cursor.clone().unwrap();

        let second_generation = open(&second_root.to_string_lossy(), |_| {}).unwrap();
        assert_ne!(first_generation, second_generation);
        assert_eq!(
            list_metadata_page(first_generation, "", None, None).status,
            FilePageStatus::Stale
        );

        let third_generation = open(&first_root.to_string_lossy(), |_| {}).unwrap();
        assert_ne!(first_generation, third_generation);
        assert_ne!(second_generation, third_generation);
        assert_eq!(
            list_metadata_page(third_generation, "", Some(&first_cursor), Some(1)).status,
            FilePageStatus::Stale
        );
        let third_page = list_metadata_page(third_generation, "", None, None);
        assert_eq!(third_page.entries[0].name, "a-1.bin");

        close();
        fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn catalog_pdf_reads_reject_a_stale_path_when_another_vault_has_the_same_name() {
        let _session = session_guard();
        let parent = std::env::temp_dir().join(format!(
            "morrow-catalog-pdf-session-{}",
            uuid::Uuid::new_v4()
        ));
        let first_root = parent.join("vault-a");
        let second_root = parent.join("vault-b");
        fs::create_dir_all(first_root.join("Media")).unwrap();
        fs::create_dir_all(second_root.join("Media")).unwrap();
        fs::write(first_root.join("Media/official.pdf"), b"vault a PDF").unwrap();
        fs::write(second_root.join("Media/official.pdf"), b"vault b PDF").unwrap();

        let first_generation = open(&first_root.to_string_lossy(), |_| {}).unwrap();
        assert_eq!(
            read_catalog_pdf(first_generation, "Media/official.pdf").unwrap(),
            b"vault a PDF"
        );

        let second_generation = open(&second_root.to_string_lossy(), |_| {}).unwrap();
        assert_ne!(first_generation, second_generation);
        assert_eq!(
            read_catalog_pdf(first_generation, "Media/official.pdf").unwrap_err(),
            VaultPdfReadStatus::Stale
        );

        let third_generation = open(&first_root.to_string_lossy(), |_| {}).unwrap();
        assert_ne!(first_generation, third_generation);
        assert_ne!(second_generation, third_generation);
        assert_eq!(
            read_catalog_pdf(first_generation, "Media/official.pdf").unwrap_err(),
            VaultPdfReadStatus::Stale
        );
        assert_eq!(
            read_catalog_pdf(third_generation, "Media/official.pdf").unwrap(),
            b"vault a PDF"
        );

        close();
        fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn media_protocol_is_generation_scoped_and_ranges_past_the_first_chunk() {
        use std::io::{Seek, SeekFrom, Write};

        let _session = session_guard();
        struct CloseSession;
        impl Drop for CloseSession {
            fn drop(&mut self) {
                close();
            }
        }
        let _close = CloseSession;
        close();

        let root =
            std::env::temp_dir().join(format!("morrow-media-range-{}", uuid::Uuid::new_v4()));
        let media = root.join("Media/Long.wav");
        fs::create_dir_all(media.parent().unwrap()).unwrap();
        let size = vault_catalog::MAX_MEDIA_RANGE_BYTES + 4096;
        let marker = b"after-first-media-chunk";
        let marker_start = vault_catalog::MAX_MEDIA_RANGE_BYTES + 128;
        let mut file = fs::File::create(&media).unwrap();
        file.set_len(size).unwrap();
        file.seek(SeekFrom::Start(marker_start)).unwrap();
        file.write_all(marker).unwrap();
        drop(file);

        let generation = open(&root.to_string_lossy(), |_| {}).unwrap();
        let path = "Media/Long.wav";
        let request = |method: tauri::http::Method,
                       requested_generation: u64,
                       range: Option<String>| {
            let uri =
                format!("morrow-file://localhost/vault/{path}?generation={requested_generation}");
            let mut builder = tauri::http::Request::builder().method(method).uri(uri);
            if let Some(range) = range {
                builder = builder.header("range", range);
            }
            crate::serve_file(&builder.body(Vec::new()).unwrap())
        };

        let head = request(tauri::http::Method::HEAD, generation, None);
        assert_eq!(head.status(), 200);
        assert!(head.body().is_empty());
        assert_eq!(head.headers()["content-length"], size.to_string());

        let first_chunk = request(
            tauri::http::Method::GET,
            generation,
            Some("bytes=0-".to_string()),
        );
        assert_eq!(first_chunk.status(), 206);
        assert_eq!(
            first_chunk.body().len() as u64,
            vault_catalog::MAX_MEDIA_RANGE_BYTES
        );
        assert_eq!(
            first_chunk.headers()["content-range"],
            format!(
                "bytes 0-{}/{size}",
                vault_catalog::MAX_MEDIA_RANGE_BYTES - 1
            )
        );

        let marker_end = marker_start + marker.len() as u64 - 1;
        let resumed = request(
            tauri::http::Method::GET,
            generation,
            Some(format!("bytes={marker_start}-{marker_end}")),
        );
        assert_eq!(resumed.status(), 206);
        assert_eq!(
            resumed.headers()["content-range"],
            format!("bytes {marker_start}-{marker_end}/{size}")
        );
        assert_eq!(resumed.body(), marker);

        let stale = request(
            tauri::http::Method::GET,
            generation.wrapping_add(1),
            Some(format!("bytes={marker_start}-{marker_end}")),
        );
        assert_eq!(stale.status(), 404);

        close();
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_media_transport_uses_revocable_loopback_capabilities_and_bounded_ranges() {
        use std::io::{Read, Seek, SeekFrom, Write};
        use std::net::TcpStream;
        use std::time::Duration;

        let _session = session_guard();
        close();
        let root =
            std::env::temp_dir().join(format!("morrow-linux-media-{}", uuid::Uuid::new_v4()));
        let media = root.join("Media/Long.webm");
        let stalled_media = root.join("Media/Stalled.webm");
        fs::create_dir_all(media.parent().unwrap()).unwrap();
        let size = vault_catalog::MAX_MEDIA_RANGE_BYTES + 4096;
        let marker = b"seek-after-first-chunk";
        let marker_start = vault_catalog::MAX_MEDIA_RANGE_BYTES + 128;
        let mut file = fs::File::create(&media).unwrap();
        file.set_len(size).unwrap();
        file.seek(SeekFrom::Start(marker_start)).unwrap();
        file.write_all(marker).unwrap();
        drop(file);
        let stalled_size = 64 * 1024 * 1024;
        fs::File::create(&stalled_media)
            .unwrap()
            .set_len(stalled_size)
            .unwrap();

        let generation = open(&root.to_string_lossy(), |_| {}).unwrap();
        let transport = crate::LinuxMediaTransport::start().unwrap();
        let issued = transport.issue(generation, "Media/Long.webm").unwrap();
        let parsed = url::Url::parse(&issued.url).unwrap();
        assert_eq!(parsed.host_str(), Some("127.0.0.1"));
        assert_eq!(parsed.port(), Some(transport.port));
        assert_eq!(parsed.path().trim_matches('/').len(), 43);
        assert!(!issued.url.contains("Long.webm"));

        let http_request = |method: &str, path: &str, range: Option<&str>| {
            let mut stream = TcpStream::connect(("127.0.0.1", transport.port)).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            write!(
                stream,
                "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n",
                transport.port
            )
            .unwrap();
            if let Some(range) = range {
                write!(stream, "Range: {range}\r\n").unwrap();
            }
            write!(stream, "\r\n").unwrap();
            let mut response = Vec::new();
            stream.read_to_end(&mut response).unwrap();
            let header_end = response
                .windows(4)
                .position(|bytes| bytes == b"\r\n\r\n")
                .unwrap_or_else(|| {
                    panic!(
                        "HTTP response was missing headers: {:?}",
                        String::from_utf8_lossy(&response)
                    )
                });
            let headers = String::from_utf8(response[..header_end].to_vec()).unwrap();
            let status = headers
                .lines()
                .next()
                .unwrap()
                .split_whitespace()
                .nth(1)
                .unwrap()
                .parse::<u16>()
                .unwrap();
            (status, headers, response[header_end + 4..].to_vec())
        };
        let issued_path = parsed.path();
        let (generic_status, generic_headers, generic_body) =
            http_request("GET", "/vault/Media/Long.webm", None);
        assert_eq!(generic_status, 404);
        assert!(generic_body.is_empty());
        assert!(generic_headers
            .to_ascii_lowercase()
            .contains("cache-control: no-store"));
        let (head_status, head_headers, head_body) = http_request("HEAD", issued_path, None);
        assert_eq!(head_status, 200);
        assert!(head_body.is_empty());
        let head_headers = head_headers.to_ascii_lowercase();
        assert!(
            head_headers.contains(&format!("content-length: {size}")),
            "HEAD headers: {head_headers}"
        );
        assert!(head_headers.contains("cache-control: no-store"));
        assert!(!head_headers.contains("access-control-allow-origin"));

        let (whole_status, whole_headers, whole_body) = http_request("GET", issued_path, None);
        assert_eq!(whole_status, 200);
        assert_eq!(whole_body.len() as u64, size);
        let whole_headers = whole_headers.to_ascii_lowercase();
        assert!(whole_headers.contains(&format!("content-length: {size}")));
        assert!(whole_headers.contains("cache-control: no-store"));
        assert!(!whole_headers.contains("transfer-encoding: chunked"));
        assert!(!whole_headers.contains("access-control-allow-origin"));
        assert_eq!(
            &whole_body[marker_start as usize..marker_start as usize + marker.len()],
            marker
        );

        let (first_status, first_headers, first_body) =
            http_request("GET", issued_path, Some("bytes=0-"));
        assert_eq!(first_status, 206);
        assert_eq!(first_body.len() as u64, size);
        assert!(first_headers
            .to_ascii_lowercase()
            .contains(&format!("content-range: bytes 0-{}/{size}", size - 1)));
        let (open_seek_status, open_seek_headers, open_seek_body) =
            http_request("GET", issued_path, Some(&format!("bytes={marker_start}-")));
        assert_eq!(open_seek_status, 206);
        assert_eq!(open_seek_body.len() as u64, size - marker_start);
        assert!(open_seek_headers.to_ascii_lowercase().contains(&format!(
            "content-range: bytes {marker_start}-{}/{size}",
            size - 1
        )));
        assert_eq!(&open_seek_body[..marker.len()], marker);

        let marker_end = marker_start + marker.len() as u64 - 1;
        let (seek_status, seek_headers, seek_body) = http_request(
            "GET",
            issued_path,
            Some(&format!("bytes={marker_start}-{marker_end}")),
        );
        assert_eq!(seek_status, 206);
        assert!(seek_headers.to_ascii_lowercase().contains(&format!(
            "content-range: bytes {marker_start}-{marker_end}/{size}"
        )));
        assert_eq!(seek_body, marker);

        let invalid_range = transport.issue(generation, "Media/Long.webm").unwrap();
        let invalid_path = url::Url::parse(&invalid_range.url)
            .unwrap()
            .path()
            .to_string();
        let (invalid_status, invalid_headers, invalid_body) =
            http_request("GET", &invalid_path, Some(&format!("bytes={size}-")));
        assert_eq!(invalid_status, 416);
        assert!(invalid_body.is_empty());
        assert!(invalid_headers
            .to_ascii_lowercase()
            .contains("cache-control: no-store"));

        let (after_probe_status, _, after_probe_body) =
            http_request("GET", &invalid_path, Some("bytes=0-1"));
        assert_eq!(after_probe_status, 206);
        assert_eq!(after_probe_body, [0, 0]);

        let stalled_stream = transport.issue(generation, "Media/Stalled.webm").unwrap();
        let stalled_path = url::Url::parse(&stalled_stream.url)
            .unwrap()
            .path()
            .to_string();
        let mut paused = TcpStream::connect(("127.0.0.1", transport.port)).unwrap();
        socket2::SockRef::from(&paused)
            .set_recv_buffer_size(1024 * 1024)
            .unwrap();
        paused
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        write!(
            paused,
            "GET {stalled_path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
            transport.port
        )
        .unwrap();
        let mut paused_headers = Vec::new();
        loop {
            let mut byte = [0];
            paused.read_exact(&mut byte).unwrap();
            paused_headers.push(byte[0]);
            assert!(paused_headers.len() <= crate::MAX_LINUX_MEDIA_HEADER_BYTES);
            if paused_headers.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        let paused_headers = String::from_utf8(paused_headers)
            .unwrap()
            .to_ascii_lowercase();
        assert!(paused_headers.starts_with("http/1.1 200"));
        assert!(paused_headers.contains(&format!("content-length: {stalled_size}")));
        assert!(paused_headers.contains("cache-control: no-store"));
        std::thread::sleep(Duration::from_millis(100));

        let (parallel_head_status, parallel_head_headers, parallel_head_body) =
            http_request("HEAD", issued_path, None);
        assert_eq!(parallel_head_status, 200);
        assert!(parallel_head_body.is_empty());
        assert!(parallel_head_headers
            .to_ascii_lowercase()
            .contains(&format!("content-length: {size}")));
        let (parallel_seek_status, parallel_seek_headers, parallel_seek_body) =
            http_request("GET", issued_path, Some(&format!("bytes={marker_start}-")));
        assert_eq!(parallel_seek_status, 206);
        assert!(parallel_seek_headers
            .to_ascii_lowercase()
            .contains(&format!(
                "content-range: bytes {marker_start}-{}/{size}",
                size - 1
            )));
        assert_eq!(&parallel_seek_body[..marker.len()], marker);

        transport.revoke(&stalled_stream.capability);
        let mut received_after_revoke = 0u64;
        let mut chunk = [0; 8192];
        let revoke_deadline = std::time::Instant::now() + Duration::from_secs(8);
        loop {
            assert!(
                std::time::Instant::now() < revoke_deadline,
                "revoked media connection remained open after {received_after_revoke} bytes"
            );
            match paused.read(&mut chunk) {
                Ok(0) => break,
                Ok(read) => received_after_revoke += read as u64,
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                    ) =>
                {
                    panic!("revoked media connection remained open: {error}");
                }
                Err(_) => break,
            }
        }
        assert!(received_after_revoke < stalled_size);

        let short_timeout_transport =
            crate::LinuxMediaTransport::start_with_write_idle_timeout(Duration::from_secs(1))
                .unwrap();
        let timeout_stream = short_timeout_transport
            .issue(generation, "Media/Stalled.webm")
            .unwrap();
        let timeout_path = url::Url::parse(&timeout_stream.url)
            .unwrap()
            .path()
            .to_string();
        let mut paused_writer =
            TcpStream::connect(("127.0.0.1", short_timeout_transport.port)).unwrap();
        socket2::SockRef::from(&paused_writer)
            .set_recv_buffer_size(1024 * 1024)
            .unwrap();
        paused_writer
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        write!(
            paused_writer,
            "GET {timeout_path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
            short_timeout_transport.port
        )
        .unwrap();
        let mut timeout_headers = Vec::new();
        loop {
            let mut byte = [0];
            paused_writer.read_exact(&mut byte).unwrap();
            timeout_headers.push(byte[0]);
            assert!(timeout_headers.len() <= crate::MAX_LINUX_MEDIA_HEADER_BYTES);
            if timeout_headers.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        assert!(String::from_utf8(timeout_headers)
            .unwrap()
            .to_ascii_lowercase()
            .contains(&format!("content-length: {stalled_size}")));
        let mut body_byte = [0];
        paused_writer.read_exact(&mut body_byte).unwrap();
        std::thread::sleep(Duration::from_millis(1500));
        let mut written_before_timeout = 0u64;
        let writer_deadline = std::time::Instant::now() + Duration::from_secs(8);
        loop {
            assert!(
                std::time::Instant::now() < writer_deadline,
                "idle media writer did not close the stalled connection"
            );
            match paused_writer.read(&mut chunk) {
                Ok(0) => break,
                Ok(read) => written_before_timeout += read as u64,
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                    ) =>
                {
                    panic!("idle media writer did not time out: {error}");
                }
                Err(_) => break,
            }
        }
        assert!(written_before_timeout < stalled_size);
        short_timeout_transport.shutdown();

        let mut slow_headers = TcpStream::connect(("127.0.0.1", transport.port)).unwrap();
        slow_headers
            .set_read_timeout(Some(Duration::from_secs(8)))
            .unwrap();
        write!(
            slow_headers,
            "GET {issued_path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Incomplete: ",
            transport.port
        )
        .unwrap();
        let header_started = std::time::Instant::now();
        let mut timed_response = Vec::new();
        let timed_result = slow_headers.read_to_end(&mut timed_response);
        assert!(header_started.elapsed() < Duration::from_secs(7));
        assert!(!matches!(
            timed_result,
            Err(ref error)
                if matches!(error.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock)
        ));

        let missing_capability = transport.issue(generation, "Media/Missing.webm").unwrap();
        let missing_path = url::Url::parse(&missing_capability.url)
            .unwrap()
            .path()
            .to_string();
        let (missing_capability_status, missing_capability_headers, missing_capability_body) =
            http_request("GET", &missing_path, None);
        assert_eq!(missing_capability_status, 404);
        assert!(missing_capability_body.is_empty());
        assert!(missing_capability_headers
            .to_ascii_lowercase()
            .contains("cache-control: no-store"));
        fs::remove_file(&media).unwrap();
        let (missing_status, missing_headers, _) =
            http_request("GET", issued_path, Some("bytes=0-1"));
        assert_eq!(missing_status, 404);
        assert!(missing_headers
            .to_ascii_lowercase()
            .contains("cache-control: no-store"));
        fs::write(&media, b"restored synthetic media").unwrap();
        let (revoked_status, _, _) = http_request("GET", issued_path, Some("bytes=0-1"));
        assert_eq!(revoked_status, 404);

        let switched = transport.issue(generation, "Media/Long.webm").unwrap();
        let other_root = root.join("other-vault");
        fs::create_dir_all(&other_root).unwrap();
        let other_generation = open(&other_root.to_string_lossy(), |_| {}).unwrap();
        assert_ne!(generation, other_generation);
        let switched_path = url::Url::parse(&switched.url).unwrap().path().to_string();
        let (switched_status, switched_headers, _) =
            http_request("GET", &switched_path, Some("bytes=0-1"));
        assert_eq!(switched_status, 404);
        assert!(switched_headers
            .to_ascii_lowercase()
            .contains("cache-control: no-store"));

        let port = transport.port;
        transport.shutdown();
        assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
        close();
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_media_shutdown_does_not_wait_for_blocked_catalog_read() {
        use std::io::{Read, Write};
        use std::net::{TcpStream, ToSocketAddrs};
        use std::time::Duration;

        let _session = session_guard();
        close();
        let root = std::env::temp_dir().join(format!(
            "morrow-linux-media-shutdown-{}",
            uuid::Uuid::new_v4()
        ));
        let media = root.join("Media/Blocked.webm");
        fs::create_dir_all(media.parent().unwrap()).unwrap();
        fs::File::create(&media)
            .unwrap()
            .set_len(8 * 1024 * 1024)
            .unwrap();
        let generation = open(&root.to_string_lossy(), |_| {}).unwrap();
        let transport = std::sync::Arc::new(crate::LinuxMediaTransport::start().unwrap());
        let issued = transport.issue(generation, "Media/Blocked.webm").unwrap();
        let parsed = url::Url::parse(&issued.url).unwrap();
        let port = transport.port;
        let state = crate::LINUX_MEDIA_TRANSPORT.get_or_init(|| std::sync::Mutex::new(None));
        *state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some(std::sync::Arc::clone(&transport));

        let (entered_sender, entered_receiver) = mpsc::channel();
        let (release_sender, release_receiver) = mpsc::channel();
        let (finished_sender, finished_receiver) = mpsc::channel();
        install_catalog_media_test_gate(Some(std::sync::Arc::new(CatalogMediaTestGate {
            generation,
            io: CatalogMediaTestIo::Range,
            entered: entered_sender,
            release: Mutex::new(release_receiver),
            finished: finished_sender,
        })));

        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        write!(
            client,
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n",
            parsed.path()
        )
        .unwrap();
        let mut headers = Vec::new();
        loop {
            let mut byte = [0];
            client.read_exact(&mut byte).unwrap();
            headers.push(byte[0]);
            assert!(headers.len() <= crate::MAX_LINUX_MEDIA_HEADER_BYTES);
            if headers.ends_with(b"\r\n\r\n") {
                break;
            }
        }

        let gate_entered = entered_receiver
            .recv_timeout(Duration::from_secs(5))
            .is_ok();
        let shutdown_started = std::time::Instant::now();
        crate::vault_close();
        let shutdown_elapsed = shutdown_started.elapsed();

        let address = ("127.0.0.1", port)
            .to_socket_addrs()
            .unwrap()
            .next()
            .unwrap();
        let old_listener_closed =
            TcpStream::connect_timeout(&address, Duration::from_millis(500)).is_err();
        let mut before_release = [0];
        let no_body_before_release = match client.read(&mut before_release) {
            Ok(0) => true,
            Ok(_) => false,
            Err(error) => matches!(
                error.kind(),
                std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::BrokenPipe
            ),
        };

        let _ = release_sender.send(());
        let gate_finished = finished_receiver
            .recv_timeout(Duration::from_secs(5))
            .is_ok();
        install_catalog_media_test_gate(None);
        let mut after_release = [0];
        let no_body_after_release = match client.read(&mut after_release) {
            Ok(0) => true,
            Ok(_) => false,
            Err(error) => matches!(
                error.kind(),
                std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::BrokenPipe
            ),
        };

        close();
        fs::remove_dir_all(root).unwrap();

        assert!(
            gate_entered,
            "the synthetic range read did not enter its gate"
        );
        assert!(gate_finished, "the blocked read did not leave its gate");
        assert!(shutdown_elapsed < Duration::from_secs(2));
        assert!(old_listener_closed, "shutdown left the old listener bound");
        assert!(headers.starts_with(b"HTTP/1.1 200"));
        assert!(
            no_body_before_release,
            "body bytes arrived before the read gate opened"
        );
        assert!(
            no_body_after_release,
            "a detached read delivered bytes after shutdown"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_media_404_revokes_capability_without_cancelling_its_response() {
        use std::io::{Read, Write};
        use std::net::TcpStream;
        use std::time::Duration;

        let _session = session_guard();
        close();
        let root =
            std::env::temp_dir().join(format!("morrow-linux-media-404-{}", uuid::Uuid::new_v4()));
        let media = root.join("Media/Revoked.webm");
        fs::create_dir_all(media.parent().unwrap()).unwrap();
        fs::File::create(&media)
            .unwrap()
            .set_len(8 * 1024 * 1024)
            .unwrap();
        let generation = open(&root.to_string_lossy(), |_| {}).unwrap();
        let transport = crate::LinuxMediaTransport::start().unwrap();
        let issued = transport.issue(generation, "Media/Revoked.webm").unwrap();
        let issued_path = url::Url::parse(&issued.url).unwrap().path().to_string();
        let port = transport.port;

        let (entered_sender, entered_receiver) = mpsc::channel();
        let (release_sender, release_receiver) = mpsc::channel();
        let (finished_sender, finished_receiver) = mpsc::channel();
        install_catalog_media_test_gate(Some(std::sync::Arc::new(CatalogMediaTestGate {
            generation,
            io: CatalogMediaTestIo::Range,
            entered: entered_sender,
            release: Mutex::new(release_receiver),
            finished: finished_sender,
        })));

        let mut first = TcpStream::connect(("127.0.0.1", port)).unwrap();
        first
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        write!(
            first,
            "GET {issued_path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut first_headers = Vec::new();
        loop {
            let mut byte = [0];
            first.read_exact(&mut byte).unwrap();
            first_headers.push(byte[0]);
            assert!(first_headers.len() <= crate::MAX_LINUX_MEDIA_HEADER_BYTES);
            if first_headers.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        let gate_entered = entered_receiver
            .recv_timeout(Duration::from_secs(5))
            .is_ok();

        let removed = fs::remove_file(&media);
        let http_request = |range: &str| -> std::io::Result<(u16, String, Vec<u8>)> {
            let mut request = TcpStream::connect(("127.0.0.1", port))?;
            request.set_read_timeout(Some(Duration::from_secs(5)))?;
            write!(
                request,
                "GET {issued_path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nRange: {range}\r\nConnection: close\r\n\r\n"
            )?;
            let mut response = Vec::new();
            request.read_to_end(&mut response)?;
            let header_end = response
                .windows(4)
                .position(|bytes| bytes == b"\r\n\r\n")
                .ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::InvalidData, "missing HTTP headers")
                })?;
            let headers = String::from_utf8(response[..header_end].to_vec())
                .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
            let status = headers
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().nth(1))
                .and_then(|status| status.parse::<u16>().ok())
                .ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::InvalidData, "missing HTTP status")
                })?;
            Ok((status, headers, response[header_end + 4..].to_vec()))
        };
        let second_response = http_request("bytes=0-1");

        let mut body_before_release = [0];
        let first_closed_before_release = match first.read(&mut body_before_release) {
            Ok(0) => true,
            Ok(_) => false,
            Err(error) => matches!(
                error.kind(),
                std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::BrokenPipe
            ),
        };

        let third_response = http_request("bytes=0-1");

        let _ = release_sender.send(());
        let gate_finished = finished_receiver
            .recv_timeout(Duration::from_secs(5))
            .is_ok();
        install_catalog_media_test_gate(None);
        let mut body_after_release = [0];
        let first_closed_after_release = match first.read(&mut body_after_release) {
            Ok(0) => true,
            Ok(_) => false,
            Err(error) => matches!(
                error.kind(),
                std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::BrokenPipe
            ),
        };

        transport.shutdown();
        close();
        fs::remove_dir_all(root).unwrap();

        assert!(
            gate_entered,
            "the first stream did not reach the chunk gate"
        );
        assert!(
            gate_finished,
            "the first stream did not leave the chunk gate"
        );
        assert!(first_headers.starts_with(b"HTTP/1.1 200"));
        assert!(removed.is_ok(), "synthetic media could not be removed");
        let (second_status, second_headers, second_body) = second_response.unwrap();
        assert_eq!(second_status, 404);
        assert!(second_body.is_empty());
        assert!(second_headers
            .to_ascii_lowercase()
            .contains("cache-control: no-store"));
        assert!(
            first_closed_before_release,
            "the active stream stayed open after 404"
        );
        assert!(
            first_closed_after_release,
            "the gated chunk published after revocation"
        );
        let (third_status, _, third_body) = third_response.unwrap();
        assert_eq!(
            third_status, 404,
            "the terminal 404 must revoke the capability"
        );
        assert!(third_body.is_empty());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_media_url_recreates_a_transport_after_the_listener_exits() {
        use std::net::TcpStream;

        let _session = session_guard();
        crate::revoke_linux_media_capabilities();
        close();
        let root =
            std::env::temp_dir().join(format!("morrow-linux-media-retry-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("Media")).unwrap();
        fs::write(root.join("Media/Retry.webm"), b"synthetic media bytes").unwrap();
        let generation = open(&root.to_string_lossy(), |_| {}).unwrap();

        let expired_transport = std::sync::Arc::new(crate::LinuxMediaTransport::start().unwrap());
        let expired_port = expired_transport.port;
        let state = crate::LINUX_MEDIA_TRANSPORT.get_or_init(|| std::sync::Mutex::new(None));
        *state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some(std::sync::Arc::clone(&expired_transport));
        expired_transport.shutdown();
        assert!(TcpStream::connect(("127.0.0.1", expired_port)).is_err());

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let media_url = runtime
            .block_on(crate::linux_media_url(
                generation,
                "Media/Retry.webm".to_string(),
            ))
            .unwrap();
        let parsed = url::Url::parse(&media_url.url).unwrap();
        let active = state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .cloned()
            .unwrap();
        assert!(active.available.load(std::sync::atomic::Ordering::Acquire));
        assert_eq!(parsed.port(), Some(active.port));
        assert!(TcpStream::connect(("127.0.0.1", active.port)).is_ok());

        crate::revoke_linux_media_capabilities();
        close();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn catalog_file_action_rejects_a_to_b_to_a_generation_and_uses_the_injected_launcher() {
        let _session = session_guard();
        let parent = std::env::temp_dir().join(format!(
            "morrow-catalog-action-session-{}",
            uuid::Uuid::new_v4()
        ));
        let first_root = parent.join("vault-a");
        let second_root = parent.join("vault-b");
        fs::create_dir_all(&first_root).unwrap();
        fs::create_dir_all(&second_root).unwrap();
        fs::write(first_root.join("Manual.docx"), b"synthetic document").unwrap();
        fs::write(second_root.join("Manual.docx"), b"synthetic other document").unwrap();

        let first_generation = open(&first_root.to_string_lossy(), |_| {}).unwrap();
        let mut launched = Vec::new();
        let first_action = act_on_catalog_file(
            first_generation,
            "Manual.docx",
            VaultFileAction::Open,
            |path, action| {
                launched.push((path.to_path_buf(), action));
                Ok(())
            },
        );
        #[cfg(windows)]
        {
            assert_eq!(first_action.status, VaultFileActionStatus::Opened);
            assert_eq!(
                launched,
                vec![(first_root.join("Manual.docx"), VaultFileAction::Open)]
            );
        }
        #[cfg(not(any(windows, unix)))]
        {
            assert_eq!(first_action.status, VaultFileActionStatus::Unavailable);
            assert!(
                launched.is_empty(),
                "unsupported platforms never call the launcher"
            );
        }
        #[cfg(unix)]
        {
            assert_eq!(first_action.status, VaultFileActionStatus::Opened);
            assert_eq!(
                launched,
                vec![(first_root.join("Manual.docx"), VaultFileAction::Open)]
            );
        }

        let second_generation = open(&second_root.to_string_lossy(), |_| {}).unwrap();
        assert_ne!(first_generation, second_generation);
        let launched_before_stale = launched.len();
        let stale_on_b = act_on_catalog_file(
            first_generation,
            "Manual.docx",
            VaultFileAction::Open,
            |_, _| {
                launched.push((PathBuf::new(), VaultFileAction::Open));
                Ok(())
            },
        );
        assert_eq!(stale_on_b.status, VaultFileActionStatus::Stale);

        let third_generation = open(&first_root.to_string_lossy(), |_| {}).unwrap();
        assert_ne!(first_generation, third_generation);
        assert_ne!(second_generation, third_generation);
        let stale_after_return_to_a = act_on_catalog_file(
            first_generation,
            "Manual.docx",
            VaultFileAction::Open,
            |_, _| {
                launched.push((PathBuf::new(), VaultFileAction::Open));
                Ok(())
            },
        );
        assert_eq!(stale_after_return_to_a.status, VaultFileActionStatus::Stale);
        assert_eq!(
            launched.len(),
            launched_before_stale,
            "stale requests never reach the launcher"
        );

        close();
        fs::remove_dir_all(parent).unwrap();
    }
}
