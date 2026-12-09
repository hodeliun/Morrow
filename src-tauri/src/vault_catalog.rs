// Metadata-only access to files in the active vault. The open session supplies a directory
// capability rooted at the canonical vault path; callers never choose an absolute path.
use crate::paths::{millis, normalize};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use cap_fs_ext::{ambient_authority, DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::Dir as CapabilityDir;
#[cfg(unix)]
use cap_std::fs::MetadataExt as CapabilityMetadataExt;
#[cfg(unix)]
use cap_std::fs::OpenOptionsExt as CapabilityOpenOptionsExt;
#[cfg(windows)]
use cap_std::fs::OpenOptionsExt as CapabilityOpenOptionsExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering as CmpOrdering;
use std::ffi::{OsStr, OsString};
use std::io::{self, Read};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt as StdMetadataExt;
#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
use std::path::{Component, Path, PathBuf};
#[cfg(windows)]
use std::process::Command;
#[cfg(windows)]
use windows::Win32::Foundation::HANDLE;
#[cfg(windows)]
use windows::Win32::Storage::FileSystem::{FileIdInfo, GetFileInformationByHandleEx, FILE_ID_INFO};

const MAX_PAGE_SIZE: usize = 200;
const DEFAULT_PAGE_SIZE: usize = 100;
const MAX_CURSOR_BYTES: usize = 8192;
const MAX_CURSOR_NAME_BYTES: usize = 1024;
const MAX_RELATIVE_PATH_BYTES: usize = 4096;
const MAX_CATALOG_IMAGE_BYTES: u64 = 100 * 1024 * 1024;
const MAX_CATALOG_PDF_BYTES: u64 = 100 * 1024 * 1024;
const TEMP_MARK: &str = ".morrow-tmp-";
const MOVE_MARK: &str = ".morrow-move-";
#[cfg(windows)]
const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
#[cfg(windows)]
const FILE_ATTRIBUTE_OFFLINE: u32 = 0x1000;
#[cfg(windows)]
const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x40000;
#[cfg(windows)]
const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x400000;
pub(crate) const MAX_MEDIA_RANGE_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileMetadata {
    pub name: String,
    pub path: String,
    pub kind: String,
    pub size: Option<u64>,
    pub modified: Option<f64>,
    pub identity: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFilePage {
    pub generation: u64,
    pub status: FilePageStatus,
    pub entries: Vec<VaultFileMetadata>,
    pub next_cursor: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum VaultFileAction {
    Open,
    Reveal,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum VaultFileActionStatus {
    Opened,
    Revealed,
    #[cfg_attr(not(windows), allow(dead_code))]
    NotFound,
    Blocked,
    InvalidResource,
    Stale,
    NoAssociation,
    Unavailable,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileActionResult {
    pub generation: u64,
    pub status: VaultFileActionStatus,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum VaultFileRenameStatus {
    Renamed,
    NotFound,
    Blocked,
    InvalidResource,
    Stale,
    Exists,
    Unavailable,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileRenameResult {
    pub generation: u64,
    pub status: VaultFileRenameStatus,
    pub path: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VaultImageReadStatus {
    NotFound,
    Blocked,
    InvalidResource,
    Stale,
    TooLarge,
    Unavailable,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VaultPdfReadStatus {
    NotFound,
    Blocked,
    InvalidResource,
    Stale,
    TooLarge,
    Unavailable,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum VaultMediaReadStatus {
    Ready,
    NotFound,
    Blocked,
    InvalidResource,
    Stale,
    OfflinePlaceholder,
    Unavailable,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultMediaReadResult {
    pub generation: u64,
    pub status: VaultMediaReadStatus,
    pub size: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilePageStatus {
    Ready,
    Empty,
    NotFound,
    Blocked,
    IoError,
    Unavailable,
    Stale,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct FilePageCursor {
    version: u8,
    generation: u64,
    directory_hash: String,
    last_name_base64: String,
}

pub(crate) struct CatalogSnapshot {
    pub(crate) real_root: PathBuf,
    pub(crate) generation: u64,
    pub(crate) metadata_root: Option<CapabilityDir>,
}

struct ActionTarget {
    path: PathBuf,
    // Windows also denies delete sharing to keep the checked path stable during handoff. On Unix,
    // no-follow capability handles validate and retain the target, but the path-based launcher
    // cannot bind a later application reopen to those handles.
    #[cfg(windows)]
    _pin: WindowsActionPin,
    #[cfg(unix)]
    _pin: PortableActionPin,
}

#[cfg(windows)]
struct WindowsActionPin {
    _directories: Vec<CapabilityDir>,
    _file: cap_std::fs::File,
}

#[cfg(unix)]
struct PortableActionPin {
    _directories: Vec<CapabilityDir>,
    _file: cap_std::fs::File,
}

// Walk to the canonical root without following aliases in any of its path components.
pub(crate) fn open_root(root: &Path) -> io::Result<CapabilityDir> {
    #[cfg(unix)]
    {
        let mut current = CapabilityDir::open_ambient_dir(Path::new("/"), ambient_authority())?;
        for component in root.components() {
            match component {
                Component::RootDir | Component::CurDir => {}
                Component::Normal(name) => current = current.open_dir_nofollow(name)?,
                Component::ParentDir | Component::Prefix(_) => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "Vault root is not a canonical absolute path.",
                    ));
                }
            }
        }
        Ok(current)
    }
    #[cfg(windows)]
    {
        let mut components = root.components();
        let Some(Component::Prefix(prefix)) = components.next() else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Vault root has no Windows disk or share root.",
            ));
        };
        let anchor = PathBuf::from(format!("{}\\", prefix.as_os_str().to_string_lossy()));
        let mut current = CapabilityDir::open_ambient_dir(&anchor, ambient_authority())?;
        for component in components {
            match component {
                Component::RootDir | Component::CurDir => {}
                Component::Normal(name) => current = current.open_dir_nofollow(name)?,
                Component::ParentDir | Component::Prefix(_) => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "Vault root is not a canonical absolute path.",
                    ));
                }
            }
        }
        Ok(current)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = root;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "The metadata catalog is unavailable on this platform.",
        ))
    }
}

fn relative_path(root: &Path, relative: &str) -> Option<PathBuf> {
    if relative.is_empty()
        || relative.len() > MAX_RELATIVE_PATH_BYTES
        || relative.contains('\0')
        || relative.contains('\\')
    {
        return None;
    }
    let path = Path::new(relative);
    if path.is_absolute() || path.has_root() || relative.starts_with('/') {
        return None;
    }
    let absolute = normalize(&root.join(path));
    if absolute != root && !absolute.starts_with(root) {
        return None;
    }
    Some(absolute)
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

fn relative_child_path(root: &Path, directory: &str, name: &str) -> Option<String> {
    if name.is_empty()
        || name.len() > MAX_CURSOR_NAME_BYTES
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
    {
        return None;
    }
    let relative = if directory.is_empty() {
        name.to_owned()
    } else {
        format!("{directory}/{name}")
    };
    let resolved = relative_path(root, &relative)?;
    (to_relative(root, &resolved) == relative).then_some(relative)
}

pub(crate) fn file_page(
    generation: u64,
    status: FilePageStatus,
    error: Option<String>,
) -> VaultFilePage {
    VaultFilePage {
        generation,
        status,
        entries: Vec::new(),
        next_cursor: None,
        error,
    }
}

fn path_error_status(error: &io::Error) -> FilePageStatus {
    match error.kind() {
        io::ErrorKind::NotFound => FilePageStatus::NotFound,
        io::ErrorKind::PermissionDenied => FilePageStatus::Blocked,
        _ => FilePageStatus::IoError,
    }
}

fn page_error(status: &FilePageStatus) -> Option<String> {
    match status {
        FilePageStatus::NotFound => Some("The folder no longer exists.".into()),
        FilePageStatus::Blocked => Some("This folder cannot be listed from the open vault.".into()),
        FilePageStatus::IoError => Some("The folder could not be read.".into()),
        FilePageStatus::Unavailable => {
            Some("The metadata catalog is unavailable for this vault.".into())
        }
        _ => None,
    }
}

fn contains_marker(name: &str, marker: &str) -> bool {
    #[cfg(windows)]
    {
        name.to_ascii_lowercase().contains(marker)
    }
    #[cfg(not(windows))]
    {
        name.contains(marker)
    }
}

fn is_protected_name(name: &str) -> bool {
    name.starts_with('.') || contains_marker(name, TEMP_MARK) || contains_marker(name, MOVE_MARK)
}

#[cfg(windows)]
fn file_attributes(metadata: &cap_std::fs::Metadata) -> u32 {
    use cap_std::fs::MetadataExt;
    metadata.file_attributes()
}

fn is_alias(metadata: &cap_std::fs::Metadata) -> bool {
    if metadata.is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        file_attributes(metadata) & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn is_offline_placeholder(metadata: &cap_std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        file_attributes(metadata)
            & (FILE_ATTRIBUTE_OFFLINE
                | FILE_ATTRIBUTE_RECALL_ON_OPEN
                | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)
            != 0
    }
    #[cfg(not(windows))]
    {
        let _ = metadata;
        false
    }
}

fn has_hidden_attribute(metadata: &cap_std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        file_attributes(metadata) & FILE_ATTRIBUTE_HIDDEN != 0
    }
    #[cfg(not(windows))]
    {
        let _ = metadata;
        false
    }
}

fn encode_file_cursor(cursor: &FilePageCursor) -> Option<String> {
    let body = serde_json::to_vec(cursor).ok()?;
    let encoded = URL_SAFE_NO_PAD.encode(body);
    if encoded.len() > MAX_CURSOR_BYTES {
        return None;
    }
    let roundtrip = decode_file_cursor(&encoded)?;
    (roundtrip.version == cursor.version
        && roundtrip.generation == cursor.generation
        && roundtrip.directory_hash == cursor.directory_hash
        && roundtrip.last_name_base64 == cursor.last_name_base64)
        .then_some(encoded)
}

fn directory_cursor_hash(directory: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(directory.as_bytes()))
}

fn decode_file_cursor(encoded: &str) -> Option<FilePageCursor> {
    if encoded.is_empty() || encoded.len() > MAX_CURSOR_BYTES {
        return None;
    }
    let body = URL_SAFE_NO_PAD.decode(encoded).ok()?;
    serde_json::from_slice(&body).ok()
}

fn metadata_directory(
    snapshot: &CatalogSnapshot,
    requested: &str,
) -> Result<CapabilityDir, FilePageStatus> {
    let Some(root) = snapshot.metadata_root.as_ref() else {
        return Err(FilePageStatus::Unavailable);
    };
    if requested.is_empty() {
        return root.try_clone().map_err(|_| FilePageStatus::IoError);
    }
    let target = relative_path(&snapshot.real_root, requested).ok_or(FilePageStatus::Blocked)?;
    if to_relative(&snapshot.real_root, &target) != requested
        || requested.split('/').any(is_protected_name)
    {
        return Err(FilePageStatus::Blocked);
    }
    let mut current = root.try_clone().map_err(|_| FilePageStatus::IoError)?;
    for part in requested.split('/') {
        let file_name = canonical_child_name(&current, part)?;
        let metadata = current
            .symlink_metadata(&file_name)
            .map_err(|error| path_error_status(&error))?;
        if is_alias(&metadata) || has_hidden_attribute(&metadata) || !metadata.is_dir() {
            return Err(FilePageStatus::Blocked);
        }
        let next = match current.open_dir_nofollow(&file_name) {
            Ok(next) => next,
            Err(error) => {
                // A directory swapped for an alias after metadata() still fails closed.
                let status = if current
                    .symlink_metadata(&file_name)
                    .is_ok_and(|metadata| is_alias(&metadata))
                {
                    FilePageStatus::Blocked
                } else {
                    path_error_status(&error)
                };
                return Err(status);
            }
        };
        current = next;
    }
    Ok(current)
}

// Resolve only names actually enumerated from the current capability. This rejects Windows case
// aliases and short-name aliases instead of letting path lookup reinterpret a caller-supplied name.
fn canonical_child_name(
    directory: &CapabilityDir,
    requested: &str,
) -> Result<OsString, FilePageStatus> {
    let entries = directory
        .entries()
        .map_err(|error| path_error_status(&error))?;
    for entry in entries {
        let entry = entry.map_err(|error| path_error_status(&error))?;
        let file_name = entry.file_name();
        if file_name.to_str() == Some(requested) {
            return Ok(file_name);
        }
    }
    match directory.symlink_metadata(requested) {
        Ok(_) => Err(FilePageStatus::Blocked),
        Err(error) => Err(path_error_status(&error)),
    }
}

fn is_page_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".canvas")
}

pub(crate) fn list_page(
    snapshot: &CatalogSnapshot,
    requested: &str,
    cursor: Option<&str>,
    limit: Option<usize>,
) -> VaultFilePage {
    let generation = snapshot.generation;
    let directory = match metadata_directory(snapshot, requested) {
        Ok(directory) => directory,
        Err(status) => return file_page(generation, status.clone(), page_error(&status)),
    };
    let cursor = match cursor {
        Some(encoded) => match decode_file_cursor(encoded) {
            Some(cursor) => Some(cursor),
            None => {
                return file_page(
                    generation,
                    FilePageStatus::Blocked,
                    Some("The page cursor is invalid.".into()),
                );
            }
        },
        None => None,
    };
    let after = if let Some(cursor) = cursor {
        if cursor.generation != generation {
            return file_page(generation, FilePageStatus::Stale, None);
        }
        let decoded_name = URL_SAFE_NO_PAD
            .decode(cursor.last_name_base64)
            .ok()
            .filter(|name| !name.is_empty() && name.len() <= MAX_CURSOR_NAME_BYTES)
            .and_then(|name| String::from_utf8(name).ok());
        if cursor.version != 2
            || cursor.directory_hash != directory_cursor_hash(requested)
            || decoded_name
                .as_deref()
                .and_then(|name| relative_child_path(&snapshot.real_root, requested, name))
                .is_none()
        {
            return file_page(
                generation,
                FilePageStatus::Blocked,
                Some("The page cursor is invalid.".into()),
            );
        }
        decoded_name
    } else {
        None
    };

    let entries = match directory.entries() {
        Ok(entries) => entries,
        Err(error) => {
            let status = path_error_status(&error);
            return file_page(generation, status.clone(), page_error(&status));
        }
    };
    let mut files = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                let status = path_error_status(&error);
                return file_page(generation, status.clone(), page_error(&status));
            }
        };
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str().map(str::to_owned) else {
            continue;
        };
        if is_protected_name(&name) {
            continue;
        }
        let Some(path) = relative_child_path(&snapshot.real_root, requested, &name) else {
            continue;
        };
        let info = match directory.symlink_metadata(&file_name) {
            Ok(info) => info,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => {
                let status = path_error_status(&error);
                return file_page(generation, status.clone(), page_error(&status));
            }
        };
        let kind = info.file_type();
        if is_alias(&info) || has_hidden_attribute(&info) || (!kind.is_dir() && !kind.is_file()) {
            continue;
        }
        if kind.is_file() && is_page_file(&name) {
            continue;
        }
        let modified = millis(info.modified().map(cap_std::time::SystemTime::into_std));
        files.push(VaultFileMetadata {
            name,
            path,
            kind: if kind.is_dir() { "folder" } else { "file" }.into(),
            size: kind.is_file().then_some(info.len()),
            modified: (modified > 0.0).then_some(modified),
            identity: entry_identity(&directory, &file_name, &info),
        });
    }
    files.sort_by(|left: &VaultFileMetadata, right: &VaultFileMetadata| {
        match left.name.cmp(&right.name) {
            CmpOrdering::Equal => left.path.cmp(&right.path),
            order => order,
        }
    });

    let page_size = limit.unwrap_or(DEFAULT_PAGE_SIZE).clamp(1, MAX_PAGE_SIZE);
    let start = after
        .as_deref()
        .map(|last| files.partition_point(|entry| entry.name.as_str() <= last))
        .unwrap_or(0);
    let end = start.saturating_add(page_size).min(files.len());
    let has_more = end < files.len();
    let mut page = file_page(
        generation,
        if files.is_empty() && after.is_none() {
            FilePageStatus::Empty
        } else {
            FilePageStatus::Ready
        },
        None,
    );
    page.entries = files.into_iter().skip(start).take(page_size).collect();
    page.next_cursor = if has_more {
        page.entries.last().and_then(|last| {
            encode_file_cursor(&FilePageCursor {
                version: 2,
                generation,
                directory_hash: directory_cursor_hash(requested),
                last_name_base64: URL_SAFE_NO_PAD.encode(last.name.as_bytes()),
            })
        })
    } else {
        None
    };
    page
}

/// Renames one listed regular file using metadata only; its contents are never opened or copied.
pub(crate) fn rename_file(
    snapshot: &CatalogSnapshot,
    requested: &str,
    new_name: &str,
    expected_size: Option<u64>,
    expected_modified: Option<f64>,
    expected_identity: Option<&str>,
) -> VaultFileRenameResult {
    let result = |status, path| VaultFileRenameResult {
        generation: snapshot.generation,
        status,
        path,
    };
    let invalid = || result(VaultFileRenameStatus::InvalidResource, None);
    let Some(expected_identity) = expected_identity else {
        return result(VaultFileRenameStatus::Unavailable, None);
    };
    let Some((directory_path, name)) = requested.rsplit_once('/') else {
        if requested.is_empty() || requested.starts_with('/') {
            return invalid();
        }
        return rename_file_in_directory(
            snapshot,
            "",
            requested,
            new_name,
            expected_size,
            expected_modified,
            expected_identity,
        );
    };
    if directory_path.split('/').any(is_protected_name) {
        return result(VaultFileRenameStatus::Blocked, None);
    }
    rename_file_in_directory(
        snapshot,
        directory_path,
        name,
        new_name,
        expected_size,
        expected_modified,
        expected_identity,
    )
}

fn rename_file_in_directory(
    snapshot: &CatalogSnapshot,
    directory_path: &str,
    requested_name: &str,
    new_name: &str,
    expected_size: Option<u64>,
    expected_modified: Option<f64>,
    expected_identity: &str,
) -> VaultFileRenameResult {
    let result = |status, path| VaultFileRenameResult {
        generation: snapshot.generation,
        status,
        path,
    };
    let source_path = if directory_path.is_empty() {
        requested_name.to_owned()
    } else {
        format!("{directory_path}/{requested_name}")
    };
    let target_path = relative_child_path(&snapshot.real_root, directory_path, new_name);
    if requested_name.is_empty()
        || requested_name.contains('/')
        || requested_name.contains('\\')
        || requested_name.contains('\0')
        || is_protected_name(requested_name)
        || is_page_file(requested_name)
        || !valid_resource_name(new_name)
        || target_path.is_none()
        || is_protected_name(new_name)
        || is_page_file(new_name)
    {
        return result(VaultFileRenameStatus::InvalidResource, None);
    }
    let Some(target_path) = target_path else {
        return result(VaultFileRenameStatus::InvalidResource, None);
    };
    let Some(root_relative_source) = relative_path(&snapshot.real_root, &source_path) else {
        return result(VaultFileRenameStatus::InvalidResource, None);
    };
    if to_relative(&snapshot.real_root, &root_relative_source) != source_path {
        return result(VaultFileRenameStatus::Blocked, None);
    }
    if source_path.to_lowercase() == target_path.to_lowercase() && source_path != target_path {
        return result(VaultFileRenameStatus::InvalidResource, None);
    }

    let directory = match metadata_directory(snapshot, directory_path) {
        Ok(directory) => directory,
        Err(FilePageStatus::Unavailable) => {
            return result(VaultFileRenameStatus::Unavailable, None)
        }
        Err(FilePageStatus::NotFound) => return result(VaultFileRenameStatus::NotFound, None),
        Err(FilePageStatus::Blocked) => return result(VaultFileRenameStatus::Blocked, None),
        Err(_) => return result(VaultFileRenameStatus::Failed, None),
    };
    let source_name = match canonical_child_name(&directory, requested_name) {
        Ok(name) => name,
        Err(FilePageStatus::NotFound) => return result(VaultFileRenameStatus::NotFound, None),
        Err(FilePageStatus::Blocked) => return result(VaultFileRenameStatus::Blocked, None),
        Err(_) => return result(VaultFileRenameStatus::Failed, None),
    };
    let metadata = match directory.symlink_metadata(&source_name) {
        Ok(metadata) => metadata,
        Err(error) => return result(path_rename_status(&error), None),
    };
    if is_alias(&metadata) || has_hidden_attribute(&metadata) {
        return result(VaultFileRenameStatus::Blocked, None);
    }
    if is_offline_placeholder(&metadata) {
        return result(VaultFileRenameStatus::Unavailable, None);
    }
    if !metadata.is_file() {
        return result(VaultFileRenameStatus::InvalidResource, None);
    }
    let modified = millis(metadata.modified().map(cap_std::time::SystemTime::into_std));
    let current_modified = (modified > 0.0).then_some(modified);
    if Some(metadata.len()) != expected_size
        || current_modified != expected_modified
        || entry_identity(&directory, &source_name, &metadata).as_deref() != Some(expected_identity)
    {
        return result(VaultFileRenameStatus::Stale, None);
    }

    let case_only = requested_name.to_lowercase() == new_name.to_lowercase();
    if !case_only {
        match directory.symlink_metadata(new_name) {
            Ok(_) => return result(VaultFileRenameStatus::Exists, None),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return result(path_rename_status(&error), None),
        }
    }
    if let Err(error) = rename_without_replacing(
        &directory,
        &source_name,
        new_name,
        expected_size,
        expected_modified,
        expected_identity,
    ) {
        let status = if error.kind() == io::ErrorKind::InvalidData {
            VaultFileRenameStatus::Stale
        } else {
            path_rename_status(&error)
        };
        return result(status, None);
    }
    result(VaultFileRenameStatus::Renamed, Some(target_path))
}

fn valid_resource_name(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with('.')
        || name.ends_with(' ')
        || name.chars().any(|character| {
            character.is_control() || matches!(character, '<' | '>' | ':' | '"' | '|' | '?' | '*')
        })
    {
        return false;
    }
    let stem = name.split('.').next().unwrap_or_default();
    let upper = stem.to_ascii_uppercase();
    if matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return false;
    }
    if let Some(number) = upper
        .strip_prefix("COM")
        .or_else(|| upper.strip_prefix("LPT"))
    {
        if matches!(
            number,
            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
        ) {
            return false;
        }
    }
    true
}

/// Moves the directory entry without opening or copying its contents, and never replaces a
/// destination that appears after the metadata check.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn rename_without_replacing(
    directory: &CapabilityDir,
    source: &OsStr,
    target: &str,
    expected_size: Option<u64>,
    expected_modified: Option<f64>,
    expected_identity: &str,
) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;

    let mut options = cap_std::fs::OpenOptions::new();
    // rustix requires an access mode; O_PATH still creates a metadata-only descriptor.
    options.read(true);
    options.custom_flags(libc::O_PATH | libc::O_NOFOLLOW | libc::O_CLOEXEC);
    options.follow(FollowSymlinks::No);
    let pinned = directory.open_with(source, &options)?;
    let pinned_metadata = pinned.metadata()?;
    let pinned_modified = millis(
        pinned_metadata
            .modified()
            .map(cap_std::time::SystemTime::into_std),
    );
    if is_alias(&pinned_metadata)
        || !pinned_metadata.is_file()
        || Some(pinned_metadata.len()) != expected_size
        || (pinned_modified > 0.0).then_some(pinned_modified) != expected_modified
        || identity_from_metadata(&pinned_metadata).as_deref() != Some(expected_identity)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "The listed file identity changed.",
        ));
    }

    let target_name = target;
    let source = std::ffi::CString::new(source.as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Invalid source name."))?;
    let target = std::ffi::CString::new(target_name.as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Invalid target name."))?;
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::renameat2(
            directory.as_raw_fd(),
            source.as_ptr(),
            directory.as_raw_fd(),
            target.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    // Android supports API 26, while Bionic only exports renameat2 from API 30.
    // Keep the same atomic no-replace operation without linking that newer symbol.
    // If the kernel or filesystem does not support it, propagate the error below.
    #[cfg(target_os = "android")]
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            directory.as_raw_fd() as libc::c_long,
            source.as_ptr(),
            directory.as_raw_fd() as libc::c_long,
            target.as_ptr(),
            libc::RENAME_NOREPLACE as libc::c_ulong,
        )
    };
    if result == 0 {
        let target_metadata = directory.symlink_metadata(OsStr::new(target_name))?;
        if is_alias(&target_metadata)
            || identity_from_metadata(&target_metadata).as_deref() != Some(expected_identity)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "The renamed file identity changed.",
            ));
        }
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_vendor = "apple")]
fn rename_without_replacing(
    directory: &CapabilityDir,
    source: &OsStr,
    target: &str,
    expected_size: Option<u64>,
    expected_modified: Option<f64>,
    expected_identity: &str,
) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;

    let mut options = cap_std::fs::OpenOptions::new();
    // O_EVTONLY remains metadata-only; the read flag supplies rustix's required access mode.
    options.read(true);
    options.custom_flags(libc::O_EVTONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC);
    options.follow(FollowSymlinks::No);
    let pinned = directory.open_with(source, &options)?;
    let pinned_metadata = pinned.metadata()?;
    let pinned_modified = millis(
        pinned_metadata
            .modified()
            .map(cap_std::time::SystemTime::into_std),
    );
    if is_alias(&pinned_metadata)
        || !pinned_metadata.is_file()
        || Some(pinned_metadata.len()) != expected_size
        || (pinned_modified > 0.0).then_some(pinned_modified) != expected_modified
        || identity_from_metadata(&pinned_metadata).as_deref() != Some(expected_identity)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "The listed file identity changed.",
        ));
    }

    let target_name = target;
    let source = std::ffi::CString::new(source.as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Invalid source name."))?;
    let target = std::ffi::CString::new(target_name.as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Invalid target name."))?;
    let result = unsafe {
        libc::renameatx_np(
            directory.as_raw_fd(),
            source.as_ptr(),
            directory.as_raw_fd(),
            target.as_ptr(),
            libc::RENAME_EXCL,
        )
    };
    if result == 0 {
        let target_metadata = directory.symlink_metadata(OsStr::new(target_name))?;
        if is_alias(&target_metadata)
            || identity_from_metadata(&target_metadata).as_deref() != Some(expected_identity)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "The renamed file identity changed.",
            ));
        }
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn rename_without_replacing(
    directory: &CapabilityDir,
    source: &OsStr,
    target: &str,
    expected_size: Option<u64>,
    expected_modified: Option<f64>,
    expected_identity: &str,
) -> io::Result<()> {
    use cap_std::fs::OpenOptions;
    use std::os::windows::io::AsRawHandle;
    use windows::Wdk::Storage::FileSystem::{
        FileRenameInformation, NtSetInformationFile, FILE_RENAME_INFORMATION,
        FILE_RENAME_INFORMATION_0,
    };
    use windows::Win32::Foundation::{RtlNtStatusToDosError, HANDLE};
    use windows::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES;
    use windows::Win32::System::IO::IO_STATUS_BLOCK;

    let mut options = OpenOptions::new();
    options.access_mode(0x0001_0000 | FILE_READ_ATTRIBUTES.0);
    options.share_mode(0x0000_0005);
    options.follow(FollowSymlinks::No);
    let file = directory.open_with(source, &options)?;
    let metadata = file.metadata()?;
    let opened_modified = millis(metadata.modified().map(cap_std::time::SystemTime::into_std));
    if is_alias(&metadata)
        || has_hidden_attribute(&metadata)
        || !metadata.is_file()
        || Some(metadata.len()) != expected_size
        || (opened_modified > 0.0).then_some(opened_modified) != expected_modified
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "The listed resource changed before it could be renamed.",
        ));
    }
    if identity_from_windows_handle(HANDLE(file.as_raw_handle() as _))? != expected_identity {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "The listed file identity changed before it could be renamed.",
        ));
    }
    let filename: Vec<u16> = target.encode_utf16().collect();
    let filename_bytes = filename
        .len()
        .checked_mul(std::mem::size_of::<u16>())
        .and_then(|length| u32::try_from(length).ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "The new name is too long."))?;
    let filename_offset = std::mem::offset_of!(FILE_RENAME_INFORMATION, FileName);
    let info_length = std::mem::size_of::<FILE_RENAME_INFORMATION>() + filename_bytes as usize;
    let words = info_length.div_ceil(std::mem::size_of::<usize>());
    let mut storage = vec![0usize; words];
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFORMATION>();
    let mut status_block = IO_STATUS_BLOCK::default();
    unsafe {
        info.write(FILE_RENAME_INFORMATION {
            Anonymous: FILE_RENAME_INFORMATION_0 {
                ReplaceIfExists: false,
            },
            RootDirectory: HANDLE::default(),
            FileNameLength: filename_bytes,
            FileName: [0],
        });
        std::ptr::copy_nonoverlapping(
            filename.as_ptr(),
            storage
                .as_mut_ptr()
                .cast::<u8>()
                .add(filename_offset)
                .cast::<u16>(),
            filename.len(),
        );
        let status = NtSetInformationFile(
            HANDLE(file.as_raw_handle() as _),
            &mut status_block,
            storage.as_ptr().cast(),
            u32::try_from(info_length).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidInput, "The new name is too long.")
            })?,
            FileRenameInformation,
        );
        if status.0 != 0 {
            let error = RtlNtStatusToDosError(status);
            return Err(io::Error::from_raw_os_error(error as i32));
        }
    }
    if identity_from_windows_handle(HANDLE(file.as_raw_handle() as _))? != expected_identity {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "The renamed file identity changed.",
        ));
    }
    Ok(())
}

#[cfg(not(any(
    target_os = "linux",
    target_os = "android",
    target_vendor = "apple",
    windows
)))]
fn rename_without_replacing(
    _directory: &CapabilityDir,
    _source: &OsStr,
    _target: &str,
    _expected_size: Option<u64>,
    _expected_modified: Option<f64>,
    _expected_identity: &str,
) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "Safe catalog rename is unavailable on this platform.",
    ))
}

fn path_rename_status(error: &io::Error) -> VaultFileRenameStatus {
    match error.kind() {
        io::ErrorKind::NotFound => VaultFileRenameStatus::NotFound,
        io::ErrorKind::PermissionDenied => VaultFileRenameStatus::Blocked,
        io::ErrorKind::AlreadyExists => VaultFileRenameStatus::Exists,
        _ => VaultFileRenameStatus::Failed,
    }
}

pub(crate) fn supports_open_extension(extension: &str) -> bool {
    matches!(
        extension,
        "doc"
            | "docx"
            | "xls"
            | "xlsx"
            | "ppt"
            | "pptx"
            | "odt"
            | "ods"
            | "odp"
            | "epub"
            | "txt"
            | "md"
            | "markdown"
            | "csv"
            | "rtf"
            | "json"
            | "xml"
            | "zip"
            | "7z"
            | "rar"
            | "tar"
            | "gz"
            | "png"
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
            | "weba"
            | "mp4"
            | "m4v"
            | "webm"
            | "mov"
            | "ogv"
            | "mkv"
            | "pdf"
            | "psd"
    )
}

fn is_media_extension(extension: &str) -> bool {
    matches!(
        extension,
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
    )
}

fn media_path_extension(requested: &str) -> Option<&str> {
    let name = requested.rsplit('/').next()?;
    let extension = Path::new(name).extension()?.to_str()?;
    Some(extension)
}

fn media_action_status(status: VaultFileActionStatus) -> VaultMediaReadStatus {
    match status {
        VaultFileActionStatus::NotFound => VaultMediaReadStatus::NotFound,
        VaultFileActionStatus::Blocked => VaultMediaReadStatus::Blocked,
        VaultFileActionStatus::InvalidResource => VaultMediaReadStatus::InvalidResource,
        VaultFileActionStatus::Stale => VaultMediaReadStatus::Stale,
        VaultFileActionStatus::Unavailable => VaultMediaReadStatus::Unavailable,
        VaultFileActionStatus::Opened
        | VaultFileActionStatus::Revealed
        | VaultFileActionStatus::NoAssociation
        | VaultFileActionStatus::Failed => VaultMediaReadStatus::Failed,
    }
}

fn media_io_status(error: &io::Error) -> VaultMediaReadStatus {
    match error.kind() {
        io::ErrorKind::NotFound => VaultMediaReadStatus::NotFound,
        io::ErrorKind::PermissionDenied => VaultMediaReadStatus::Blocked,
        io::ErrorKind::Unsupported => VaultMediaReadStatus::Unavailable,
        _ => VaultMediaReadStatus::Failed,
    }
}

fn media_page_status(status: FilePageStatus) -> VaultMediaReadStatus {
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

/// Checks a media path through the vault's no-follow metadata capability without opening its data.
/// Online-only cloud placeholders are reported as unavailable instead of being hydrated by a preview.
pub(crate) fn media_info(
    snapshot: &CatalogSnapshot,
    requested: &str,
) -> Result<u64, VaultMediaReadStatus> {
    let extension = media_path_extension(requested).ok_or(VaultMediaReadStatus::InvalidResource)?;
    if !is_media_extension(&extension.to_ascii_lowercase()) {
        return Err(VaultMediaReadStatus::InvalidResource);
    }
    let name = requested
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .ok_or(VaultMediaReadStatus::InvalidResource)?;
    let directory_path = requested
        .rsplit_once('/')
        .map(|(directory, _)| directory)
        .unwrap_or_default();
    let directory = metadata_directory(snapshot, directory_path).map_err(media_page_status)?;
    let file_name = canonical_child_name(&directory, name)
        .map_err(|status| media_action_status(action_page_status(status)))?;
    let metadata = directory
        .symlink_metadata(&file_name)
        .map_err(|error| media_io_status(&error))?;
    if is_offline_placeholder(&metadata) {
        return Err(VaultMediaReadStatus::OfflinePlaceholder);
    }
    if is_alias(&metadata) || has_hidden_attribute(&metadata) {
        return Err(VaultMediaReadStatus::Blocked);
    }
    if !metadata.is_file() {
        return Err(VaultMediaReadStatus::InvalidResource);
    }
    let size = metadata.len();
    if size == 0 {
        return Err(VaultMediaReadStatus::Unavailable);
    }
    Ok(size)
}

/// Reads only a bounded media byte range through a pinned, generation-authorized file handle.
pub(crate) fn read_media_range(
    snapshot: &CatalogSnapshot,
    requested: &str,
    start: u64,
    end: u64,
) -> Result<(u64, Vec<u8>), VaultMediaReadStatus> {
    if end < start || end - start + 1 > MAX_MEDIA_RANGE_BYTES {
        return Err(VaultMediaReadStatus::InvalidResource);
    }
    let extension = media_path_extension(requested).ok_or(VaultMediaReadStatus::InvalidResource)?;
    if !is_media_extension(&extension.to_ascii_lowercase()) {
        return Err(VaultMediaReadStatus::InvalidResource);
    }
    let mut target =
        action_target(snapshot, requested, VaultFileAction::Open).map_err(media_action_status)?;
    #[cfg(any(unix, windows))]
    {
        use std::io::{Read, Seek, SeekFrom};
        let file = &mut target._pin._file;
        let metadata = file.metadata().map_err(|error| media_io_status(&error))?;
        if is_offline_placeholder(&metadata) {
            return Err(VaultMediaReadStatus::OfflinePlaceholder);
        }
        let size = metadata.len();
        if start >= size || end >= size {
            return Err(VaultMediaReadStatus::NotFound);
        }
        let mut data = vec![0; (end - start + 1) as usize];
        file.seek(SeekFrom::Start(start))
            .and_then(|_| file.read_exact(&mut data))
            .map_err(|error| media_io_status(&error))?;
        Ok((size, data))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = target;
        Err(VaultMediaReadStatus::Unavailable)
    }
}

fn action_target(
    snapshot: &CatalogSnapshot,
    requested: &str,
    action: VaultFileAction,
) -> Result<ActionTarget, VaultFileActionStatus> {
    let Some(absolute) = relative_path(&snapshot.real_root, requested) else {
        return Err(VaultFileActionStatus::Blocked);
    };
    if to_relative(&snapshot.real_root, &absolute) != requested
        || requested.split('/').any(is_protected_name)
    {
        return Err(VaultFileActionStatus::Blocked);
    }

    let name = requested
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .ok_or(VaultFileActionStatus::InvalidResource)?;
    let extension = Path::new(name)
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let supported = match action {
        VaultFileAction::Reveal => matches!(extension.as_str(), "docx" | "psd"),
        VaultFileAction::Open => supports_open_extension(&extension),
    };
    if !supported {
        return Err(VaultFileActionStatus::InvalidResource);
    }

    #[cfg(windows)]
    {
        let pin = pin_windows_action_target(snapshot, requested)?;
        return Ok(ActionTarget {
            path: absolute,
            _pin: pin,
        });
    }

    #[cfg(unix)]
    {
        let pin = pin_portable_action_target(snapshot, requested)?;
        Ok(ActionTarget {
            path: absolute,
            _pin: pin,
        })
    }

    #[cfg(not(any(windows, unix)))]
    {
        let _ = (absolute, name);
        Err(VaultFileActionStatus::Unavailable)
    }
}

fn action_io_status(error: &io::Error) -> VaultFileActionStatus {
    match error.kind() {
        io::ErrorKind::NotFound => VaultFileActionStatus::NotFound,
        io::ErrorKind::PermissionDenied => VaultFileActionStatus::Blocked,
        _ => VaultFileActionStatus::Failed,
    }
}

fn action_page_status(status: FilePageStatus) -> VaultFileActionStatus {
    match status {
        FilePageStatus::NotFound => VaultFileActionStatus::NotFound,
        FilePageStatus::Blocked => VaultFileActionStatus::Blocked,
        FilePageStatus::IoError => VaultFileActionStatus::Failed,
        FilePageStatus::Unavailable => VaultFileActionStatus::Unavailable,
        FilePageStatus::Stale => VaultFileActionStatus::Stale,
        FilePageStatus::Ready | FilePageStatus::Empty => VaultFileActionStatus::Failed,
    }
}

fn image_read_action_status(status: VaultFileActionStatus) -> VaultImageReadStatus {
    match status {
        VaultFileActionStatus::NotFound => VaultImageReadStatus::NotFound,
        VaultFileActionStatus::Blocked => VaultImageReadStatus::Blocked,
        VaultFileActionStatus::InvalidResource => VaultImageReadStatus::InvalidResource,
        VaultFileActionStatus::Stale => VaultImageReadStatus::Stale,
        VaultFileActionStatus::Unavailable => VaultImageReadStatus::Unavailable,
        VaultFileActionStatus::Opened
        | VaultFileActionStatus::Revealed
        | VaultFileActionStatus::NoAssociation
        | VaultFileActionStatus::Failed => VaultImageReadStatus::Failed,
    }
}

fn is_image_extension(extension: &str) -> bool {
    matches!(
        extension,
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
    )
}

fn image_read_io_status(error: &io::Error) -> VaultImageReadStatus {
    match error.kind() {
        io::ErrorKind::NotFound => VaultImageReadStatus::NotFound,
        io::ErrorKind::PermissionDenied => VaultImageReadStatus::Blocked,
        _ => VaultImageReadStatus::Failed,
    }
}

fn pdf_read_action_status(status: VaultFileActionStatus) -> VaultPdfReadStatus {
    match status {
        VaultFileActionStatus::NotFound => VaultPdfReadStatus::NotFound,
        VaultFileActionStatus::Blocked => VaultPdfReadStatus::Blocked,
        VaultFileActionStatus::InvalidResource => VaultPdfReadStatus::InvalidResource,
        VaultFileActionStatus::Stale => VaultPdfReadStatus::Stale,
        VaultFileActionStatus::Unavailable => VaultPdfReadStatus::Unavailable,
        VaultFileActionStatus::Opened
        | VaultFileActionStatus::Revealed
        | VaultFileActionStatus::NoAssociation
        | VaultFileActionStatus::Failed => VaultPdfReadStatus::Failed,
    }
}

fn pdf_read_io_status(error: &io::Error) -> VaultPdfReadStatus {
    match error.kind() {
        io::ErrorKind::NotFound => VaultPdfReadStatus::NotFound,
        io::ErrorKind::PermissionDenied => VaultPdfReadStatus::Blocked,
        _ => VaultPdfReadStatus::Failed,
    }
}

/// Reads one image through the same pinned, generation-authorized target used by catalog actions.
/// The renderer always receives image bytes and never a filesystem URL or document markup.
pub(crate) fn read_image(
    snapshot: &CatalogSnapshot,
    requested: &str,
) -> Result<Vec<u8>, VaultImageReadStatus> {
    let name = requested
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .ok_or(VaultImageReadStatus::InvalidResource)?;
    let extension = Path::new(name)
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !is_image_extension(&extension) {
        return Err(VaultImageReadStatus::InvalidResource);
    }

    let mut target = action_target(snapshot, requested, VaultFileAction::Open)
        .map_err(image_read_action_status)?;
    #[cfg(any(unix, windows))]
    {
        let file = &mut target._pin._file;
        let size = file
            .metadata()
            .map_err(|error| image_read_io_status(&error))?
            .len();
        if size > MAX_CATALOG_IMAGE_BYTES {
            return Err(VaultImageReadStatus::TooLarge);
        }
        let mut data = Vec::with_capacity(size.min(MAX_CATALOG_IMAGE_BYTES) as usize);
        file.take(MAX_CATALOG_IMAGE_BYTES + 1)
            .read_to_end(&mut data)
            .map_err(|error| image_read_io_status(&error))?;
        if data.len() as u64 > MAX_CATALOG_IMAGE_BYTES {
            return Err(VaultImageReadStatus::TooLarge);
        }
        Ok(data)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = target;
        Err(VaultImageReadStatus::Unavailable)
    }
}

/// Reads one PDF through a generation-scoped pinned target for the dedicated read-only viewer.
/// The renderer receives bounded bytes, never a filesystem URL or a write capability.
pub(crate) fn read_pdf(
    snapshot: &CatalogSnapshot,
    requested: &str,
) -> Result<Vec<u8>, VaultPdfReadStatus> {
    let name = requested
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .ok_or(VaultPdfReadStatus::InvalidResource)?;
    let extension = Path::new(name)
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if extension != "pdf" {
        return Err(VaultPdfReadStatus::InvalidResource);
    }

    let mut target = action_target(snapshot, requested, VaultFileAction::Open)
        .map_err(pdf_read_action_status)?;
    #[cfg(any(unix, windows))]
    {
        let file = &mut target._pin._file;
        let size = file
            .metadata()
            .map_err(|error| pdf_read_io_status(&error))?
            .len();
        if size > MAX_CATALOG_PDF_BYTES {
            return Err(VaultPdfReadStatus::TooLarge);
        }
        let mut data = Vec::with_capacity(size.min(MAX_CATALOG_PDF_BYTES) as usize);
        file.take(MAX_CATALOG_PDF_BYTES + 1)
            .read_to_end(&mut data)
            .map_err(|error| pdf_read_io_status(&error))?;
        if data.len() as u64 > MAX_CATALOG_PDF_BYTES {
            return Err(VaultPdfReadStatus::TooLarge);
        }
        Ok(data)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = target;
        Err(VaultPdfReadStatus::Unavailable)
    }
}

#[cfg(unix)]
fn pin_portable_action_target(
    snapshot: &CatalogSnapshot,
    requested: &str,
) -> Result<PortableActionPin, VaultFileActionStatus> {
    let capability_root = snapshot
        .metadata_root
        .as_ref()
        .ok_or(VaultFileActionStatus::Unavailable)?;
    let capability_metadata = capability_root
        .dir_metadata()
        .map_err(|error| action_io_status(&error))?;
    let path_metadata =
        std::fs::symlink_metadata(&snapshot.real_root).map_err(|error| action_io_status(&error))?;
    if is_alias(&capability_metadata)
        || !capability_metadata.is_dir()
        || path_metadata.file_type().is_symlink()
        || !path_metadata.is_dir()
        || capability_metadata.dev() != path_metadata.dev()
        || capability_metadata.ino() != path_metadata.ino()
    {
        return Err(VaultFileActionStatus::Blocked);
    }

    let mut directories = vec![capability_root
        .try_clone()
        .map_err(|error| action_io_status(&error))?];
    let mut current = capability_root
        .try_clone()
        .map_err(|error| action_io_status(&error))?;
    let name = requested
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .ok_or(VaultFileActionStatus::InvalidResource)?;
    let directory = requested
        .rsplit_once('/')
        .map(|(directory, _)| directory)
        .unwrap_or_default();
    if !directory.is_empty() {
        for part in directory.split('/') {
            let file_name = canonical_child_name(&current, part).map_err(action_page_status)?;
            let metadata = current
                .symlink_metadata(&file_name)
                .map_err(|error| action_io_status(&error))?;
            if is_alias(&metadata) || has_hidden_attribute(&metadata) || !metadata.is_dir() {
                return Err(VaultFileActionStatus::Blocked);
            }
            let next = current
                .open_dir_nofollow(&file_name)
                .map_err(|error| action_io_status(&error))?;
            directories.push(next.try_clone().map_err(|error| action_io_status(&error))?);
            current = next;
        }
    }

    let file_name = canonical_child_name(&current, name).map_err(action_page_status)?;
    let metadata = current
        .symlink_metadata(&file_name)
        .map_err(|error| action_io_status(&error))?;
    if is_alias(&metadata) || has_hidden_attribute(&metadata) {
        return Err(VaultFileActionStatus::Blocked);
    }
    if !metadata.is_file() {
        return Err(VaultFileActionStatus::InvalidResource);
    }

    let mut options = cap_std::fs::OpenOptions::new();
    options.read(true);
    options.follow(FollowSymlinks::No);
    let file = match current.open_with(&file_name, &options) {
        Ok(file) => file,
        Err(error) => {
            if current
                .symlink_metadata(&file_name)
                .is_ok_and(|metadata| is_alias(&metadata) || has_hidden_attribute(&metadata))
            {
                return Err(VaultFileActionStatus::Blocked);
            }
            return Err(action_io_status(&error));
        }
    };
    let opened_file = file.metadata().map_err(|error| action_io_status(&error))?;
    if is_alias(&opened_file) || has_hidden_attribute(&opened_file) {
        return Err(VaultFileActionStatus::Blocked);
    }
    if !opened_file.is_file() {
        return Err(VaultFileActionStatus::InvalidResource);
    }

    Ok(PortableActionPin {
        _directories: directories,
        _file: file,
    })
}

#[cfg(windows)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct WindowsFileIdentity {
    volume_serial_number: u64,
    file_id: [u8; 16],
}

#[cfg(windows)]
fn windows_file_identity(handle: HANDLE) -> io::Result<WindowsFileIdentity> {
    let mut info = FILE_ID_INFO::default();
    // Require FileIdInfo. In particular, do not fall back to the legacy 64-bit file index,
    // which Microsoft documents as not guaranteed unique on ReFS.
    unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileIdInfo,
            (&mut info as *mut FILE_ID_INFO).cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )
    }
    .map_err(|error| io::Error::new(io::ErrorKind::Other, error.to_string()))?;

    Ok(WindowsFileIdentity {
        volume_serial_number: info.VolumeSerialNumber,
        file_id: info.FileId.Identifier,
    })
}

#[cfg(windows)]
fn identity_from_windows_handle(handle: HANDLE) -> io::Result<String> {
    let identity = windows_file_identity(handle)?;
    let file_id = identity
        .file_id
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    Ok(format!(
        "windows:{:016x}:{file_id}",
        identity.volume_serial_number
    ))
}

#[cfg(unix)]
fn identity_from_metadata(metadata: &cap_std::fs::Metadata) -> Option<String> {
    let device = metadata.dev();
    let inode = metadata.ino();
    (inode != 0).then(|| format!("unix:{device:x}:{inode:x}"))
}

#[cfg(unix)]
fn entry_identity(
    _directory: &CapabilityDir,
    _name: &OsStr,
    metadata: &cap_std::fs::Metadata,
) -> Option<String> {
    identity_from_metadata(metadata)
}

#[cfg(windows)]
fn entry_identity(
    directory: &CapabilityDir,
    name: &OsStr,
    metadata: &cap_std::fs::Metadata,
) -> Option<String> {
    use cap_std::fs::OpenOptions;
    use windows::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES;

    if is_offline_placeholder(metadata) || is_alias(metadata) || !metadata.is_file() {
        return None;
    }
    let mut options = OpenOptions::new();
    options.access_mode(FILE_READ_ATTRIBUTES.0);
    options.share_mode(0x0000_0007);
    options.follow(FollowSymlinks::No);
    let file = directory.open_with(name, &options).ok()?;
    let opened = file.metadata().ok()?;
    if is_offline_placeholder(&opened) || is_alias(&opened) || !opened.is_file() {
        return None;
    }
    identity_from_windows_handle(HANDLE(file.as_raw_handle() as _)).ok()
}

#[cfg(not(any(unix, windows)))]
fn entry_identity(
    _directory: &CapabilityDir,
    _name: &OsStr,
    _metadata: &cap_std::fs::Metadata,
) -> Option<String> {
    None
}

#[cfg(windows)]
fn compare_windows_file_id_results(
    left: io::Result<WindowsFileIdentity>,
    right: io::Result<WindowsFileIdentity>,
) -> io::Result<bool> {
    Ok(left? == right?)
}

#[cfg(windows)]
fn same_windows_file_identity(left: &CapabilityDir, right: &CapabilityDir) -> io::Result<bool> {
    compare_windows_file_id_results(
        windows_file_identity(HANDLE(left.as_raw_handle())),
        windows_file_identity(HANDLE(right.as_raw_handle())),
    )
}

#[cfg(windows)]
fn pin_windows_root_path(
    root: &Path,
    capability_root: &CapabilityDir,
) -> Result<Vec<CapabilityDir>, VaultFileActionStatus> {
    let mut components = root.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return Err(VaultFileActionStatus::Blocked);
    };
    let anchor = PathBuf::from(format!("{}\\", prefix.as_os_str().to_string_lossy()));
    let mut current = CapabilityDir::open_ambient_dir(&anchor, ambient_authority())
        .map_err(|error| action_io_status(&error))?;
    let mut directories = vec![current
        .try_clone()
        .map_err(|error| action_io_status(&error))?];

    for component in components {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(name) => {
                let next = current
                    .open_dir_nofollow(name)
                    .map_err(|error| action_io_status(&error))?;
                directories.push(next.try_clone().map_err(|error| action_io_status(&error))?);
                current = next;
            }
            Component::ParentDir | Component::Prefix(_) => {
                return Err(VaultFileActionStatus::Blocked);
            }
        }
    }

    let opened_root = current
        .dir_metadata()
        .map_err(|error| action_io_status(&error))?;
    if is_alias(&opened_root) || has_hidden_attribute(&opened_root) || !opened_root.is_dir() {
        return Err(VaultFileActionStatus::Blocked);
    }
    if !same_windows_file_identity(&current, capability_root)
        .map_err(|error| action_io_status(&error))?
    {
        return Err(VaultFileActionStatus::Blocked);
    }

    Ok(directories)
}

#[cfg(windows)]
fn pin_windows_action_target(
    snapshot: &CatalogSnapshot,
    requested: &str,
) -> Result<WindowsActionPin, VaultFileActionStatus> {
    let capability_root = snapshot
        .metadata_root
        .as_ref()
        .ok_or(VaultFileActionStatus::Unavailable)?;
    let mut directories = pin_windows_root_path(&snapshot.real_root, capability_root)?;
    let mut current = capability_root
        .try_clone()
        .map_err(|error| action_io_status(&error))?;
    directories.push(
        current
            .try_clone()
            .map_err(|error| action_io_status(&error))?,
    );

    let name = requested
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .ok_or(VaultFileActionStatus::InvalidResource)?;
    let directory = requested
        .rsplit_once('/')
        .map(|(directory, _)| directory)
        .unwrap_or_default();
    if !directory.is_empty() {
        for part in directory.split('/') {
            let file_name = canonical_child_name(&current, part).map_err(action_page_status)?;
            let metadata = current
                .symlink_metadata(&file_name)
                .map_err(|error| action_io_status(&error))?;
            if is_alias(&metadata) || has_hidden_attribute(&metadata) || !metadata.is_dir() {
                return Err(VaultFileActionStatus::Blocked);
            }
            let next = current
                .open_dir_nofollow(&file_name)
                .map_err(|error| action_io_status(&error))?;
            directories.push(next.try_clone().map_err(|error| action_io_status(&error))?);
            current = next;
        }
    }

    let file_name = canonical_child_name(&current, name).map_err(action_page_status)?;
    let metadata = current
        .symlink_metadata(&file_name)
        .map_err(|error| action_io_status(&error))?;
    if is_alias(&metadata) || has_hidden_attribute(&metadata) {
        return Err(VaultFileActionStatus::Blocked);
    }
    if !metadata.is_file() {
        return Err(VaultFileActionStatus::InvalidResource);
    }

    let mut options = cap_std::fs::OpenOptions::new();
    options.read(true);
    options.follow(FollowSymlinks::No);
    // FILE_SHARE_READ | FILE_SHARE_WRITE; deliberately omit FILE_SHARE_DELETE so
    // the exact file object cannot be renamed or replaced before the opener handoff.
    options.share_mode(0x1 | 0x2);
    let file = match current.open_with(&file_name, &options) {
        Ok(file) => file,
        Err(error) => {
            if current
                .symlink_metadata(&file_name)
                .is_ok_and(|metadata| is_alias(&metadata) || has_hidden_attribute(&metadata))
            {
                return Err(VaultFileActionStatus::Blocked);
            }
            return Err(action_io_status(&error));
        }
    };
    let opened_file = file.metadata().map_err(|error| action_io_status(&error))?;
    if is_alias(&opened_file) || has_hidden_attribute(&opened_file) {
        return Err(VaultFileActionStatus::Blocked);
    }
    if !opened_file.is_file() {
        return Err(VaultFileActionStatus::InvalidResource);
    }

    Ok(WindowsActionPin {
        _directories: directories,
        _file: file,
    })
}

fn is_no_association(error: &io::Error) -> bool {
    #[cfg(windows)]
    {
        // ShellExecuteEx reports ERROR_NO_ASSOCIATION when Windows has no handler for an extension.
        error.raw_os_error() == Some(1155)
    }
    #[cfg(not(windows))]
    {
        let _ = error;
        false
    }
}

pub(crate) fn act_on_file(
    snapshot: &CatalogSnapshot,
    requested: &str,
    action: VaultFileAction,
    launch: impl FnOnce(&Path, VaultFileAction) -> io::Result<()>,
) -> VaultFileActionResult {
    act_on_file_with_application(snapshot, requested, action, None, |target, action, _| {
        launch(target, action)
    })
}

pub(crate) fn act_on_file_with_application(
    snapshot: &CatalogSnapshot,
    requested: &str,
    action: VaultFileAction,
    application_id: Option<&str>,
    launch: impl FnOnce(&Path, VaultFileAction, Option<&str>) -> io::Result<()>,
) -> VaultFileActionResult {
    let generation = snapshot.generation;
    let result = |status| VaultFileActionResult { generation, status };
    if action == VaultFileAction::Reveal && application_id.is_some() {
        return result(VaultFileActionStatus::InvalidResource);
    }
    let target = match action_target(snapshot, requested, action) {
        Ok(target) => target,
        Err(status) => return result(status),
    };

    match launch(&target.path, action, application_id) {
        Ok(()) => result(match action {
            VaultFileAction::Open => VaultFileActionStatus::Opened,
            VaultFileAction::Reveal => VaultFileActionStatus::Revealed,
        }),
        Err(error) if is_no_association(&error) => result(VaultFileActionStatus::NoAssociation),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            // Distinguish a missing file from a launcher that has no registered file handler.
            match action_target(snapshot, requested, action) {
                Err(VaultFileActionStatus::NotFound) => result(VaultFileActionStatus::NotFound),
                Err(status) => result(status),
                Ok(_) => result(VaultFileActionStatus::NoAssociation),
            }
        }
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            result(VaultFileActionStatus::Blocked)
        }
        Err(error) if error.kind() == io::ErrorKind::Unsupported => {
            result(VaultFileActionStatus::Unavailable)
        }
        Err(_) => result(VaultFileActionStatus::Failed),
    }
}

type Result<T, E = FilePageStatus> = std::result::Result<T, E>;

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::fs;

    fn test_root(label: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("morrow-catalog-{label}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn open_extensions_are_limited_to_supported_non_executable_file_types() {
        assert!(supports_open_extension("docx"));
        assert!(supports_open_extension("pdf"));
        assert!(supports_open_extension("mp4"));
        assert!(!supports_open_extension("exe"));
        assert!(!supports_open_extension("bat"));
        assert!(!supports_open_extension("unknown"));
    }

    #[test]
    fn image_reads_are_generation_scoped_path_safe_and_bounded() {
        let root = test_root("image-read");
        fs::create_dir_all(root.join("Media")).unwrap();
        fs::write(root.join("Media/photo.png"), b"image bytes").unwrap();
        fs::write(root.join("Media/manual.pdf"), b"not an image").unwrap();
        let huge = fs::File::create(root.join("Media/huge.jpg")).unwrap();
        huge.set_len(MAX_CATALOG_IMAGE_BYTES + 1).unwrap();
        let snapshot = snapshot_for(&root, 115);

        assert_eq!(
            read_image(&snapshot, "Media/photo.png").unwrap(),
            b"image bytes"
        );
        assert_eq!(
            read_image(&snapshot, "Media/manual.pdf").unwrap_err(),
            VaultImageReadStatus::InvalidResource
        );
        assert_eq!(
            read_image(&snapshot, "Media/missing.png").unwrap_err(),
            VaultImageReadStatus::NotFound
        );
        assert_eq!(
            read_image(&snapshot, "../outside.png").unwrap_err(),
            VaultImageReadStatus::Blocked
        );
        assert_eq!(
            read_image(&snapshot, "Media/huge.jpg").unwrap_err(),
            VaultImageReadStatus::TooLarge
        );

        drop(snapshot);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pdf_reads_are_read_only_path_safe_and_bounded() {
        let root = test_root("pdf-read");
        fs::create_dir_all(root.join("Media")).unwrap();
        fs::write(
            root.join("Media/official.PDF"),
            b"%PDF-1.4 synthetic PDF bytes",
        )
        .unwrap();
        fs::write(root.join("Media/photo.png"), b"not a PDF").unwrap();
        fs::write(root.join("Media/.hidden.pdf"), b"hidden PDF").unwrap();
        let huge = fs::File::create(root.join("Media/huge.pdf")).unwrap();
        huge.set_len(MAX_CATALOG_PDF_BYTES + 1).unwrap();
        let snapshot = snapshot_for(&root, 116);

        assert_eq!(
            read_pdf(&snapshot, "Media/official.PDF").unwrap(),
            b"%PDF-1.4 synthetic PDF bytes"
        );
        assert_eq!(
            read_pdf(&snapshot, "Media/photo.png").unwrap_err(),
            VaultPdfReadStatus::InvalidResource
        );
        assert_eq!(
            read_pdf(&snapshot, "Media/missing.pdf").unwrap_err(),
            VaultPdfReadStatus::NotFound
        );
        assert_eq!(
            read_pdf(&snapshot, "../outside.pdf").unwrap_err(),
            VaultPdfReadStatus::Blocked
        );
        assert_eq!(
            read_pdf(&snapshot, "Media/.hidden.pdf").unwrap_err(),
            VaultPdfReadStatus::Blocked
        );
        assert_eq!(
            read_pdf(&snapshot, "Media/huge.pdf").unwrap_err(),
            VaultPdfReadStatus::TooLarge
        );

        drop(snapshot);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn media_info_avoids_data_reads_and_media_ranges_are_bounded_and_path_safe() {
        let root = test_root("media-read");
        fs::create_dir_all(root.join("Media")).unwrap();
        fs::write(
            root.join("Media/Review.webm"),
            (0u8..=255).collect::<Vec<_>>(),
        )
        .unwrap();
        fs::write(root.join("Media/Empty.wav"), b"").unwrap();
        let snapshot = snapshot_for(&root, 117);

        assert_eq!(media_info(&snapshot, "Media/Review.webm"), Ok(256));
        assert_eq!(
            media_info(&snapshot, "Media/Missing.webm"),
            Err(VaultMediaReadStatus::NotFound)
        );
        assert_eq!(
            media_info(&snapshot, "Media/Empty.wav"),
            Err(VaultMediaReadStatus::Unavailable)
        );
        assert_eq!(
            media_info(&snapshot, "Media/Guide.pdf"),
            Err(VaultMediaReadStatus::InvalidResource)
        );
        assert_eq!(
            media_info(&snapshot, "../outside.webm"),
            Err(VaultMediaReadStatus::Blocked)
        );

        let (size, bytes) = read_media_range(&snapshot, "Media/Review.webm", 10, 19).unwrap();
        assert_eq!(size, 256);
        assert_eq!(bytes, (10u8..20).collect::<Vec<_>>());
        assert_eq!(
            read_media_range(&snapshot, "Media/Review.webm", 0, MAX_MEDIA_RANGE_BYTES),
            Err(VaultMediaReadStatus::InvalidResource)
        );
        assert_eq!(
            read_media_range(&snapshot, "../outside.webm", 0, 1),
            Err(VaultMediaReadStatus::Blocked)
        );

        drop(snapshot);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn media_info_reports_offline_placeholder_from_metadata_without_reading_data() {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::{SetFileAttributesW, FILE_FLAGS_AND_ATTRIBUTES};

        let root = test_root("media-offline-placeholder");
        fs::create_dir_all(root.join("Media")).unwrap();
        let media = root.join("Media/OnlineOnly.wav");
        fs::write(&media, b"synthetic online-only bytes").unwrap();
        let wide_path: Vec<u16> = media
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        unsafe {
            SetFileAttributesW(
                PCWSTR(wide_path.as_ptr()),
                FILE_FLAGS_AND_ATTRIBUTES(FILE_ATTRIBUTE_OFFLINE),
            )
            .unwrap();
        }

        let result = {
            let snapshot = snapshot_for(&root, 118);
            media_info(&snapshot, "Media/OnlineOnly.wav")
        };

        unsafe {
            SetFileAttributesW(PCWSTR(wide_path.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(0x80))
                .unwrap();
        }
        fs::remove_dir_all(root).unwrap();
        assert_eq!(result, Err(VaultMediaReadStatus::OfflinePlaceholder));
    }

    #[test]
    fn catalog_file_rename_checks_the_listed_metadata_and_preserves_bytes() {
        let root = test_root("rename-file");
        fs::create_dir_all(root.join("Media")).unwrap();
        let original = b"synthetic PDF bytes\0\xff";
        let existing = b"leave this destination alone";
        fs::write(root.join("Media/Guide.pdf"), original).unwrap();
        fs::write(root.join("Media/Existing.pdf"), existing).unwrap();
        let snapshot = snapshot_for(&root, 120);
        let listed = list_page(&snapshot, "Media", None, None);
        let guide = listed
            .entries
            .iter()
            .find(|entry| entry.path == "Media/Guide.pdf")
            .unwrap();
        let original_hash = Sha256::digest(original);
        let existing_hash = Sha256::digest(existing);

        for invalid_name in ["COM¹", "LPT³.log"] {
            let invalid = rename_file(
                &snapshot,
                "Media/Guide.pdf",
                invalid_name,
                guide.size,
                guide.modified,
                guide.identity.as_deref(),
            );
            assert_eq!(invalid.status, VaultFileRenameStatus::InvalidResource);
        }

        let renamed = rename_file(
            &snapshot,
            "Media/Guide.pdf",
            "Guide final.pdf",
            guide.size,
            guide.modified,
            guide.identity.as_deref(),
        );
        assert_eq!(renamed.status, VaultFileRenameStatus::Renamed);
        assert_eq!(renamed.path.as_deref(), Some("Media/Guide final.pdf"));
        assert_eq!(
            Sha256::digest(fs::read(root.join("Media/Guide final.pdf")).unwrap()),
            original_hash
        );

        let collision = rename_file(
            &snapshot,
            "Media/Guide final.pdf",
            "Existing.pdf",
            guide.size,
            guide.modified,
            guide.identity.as_deref(),
        );
        assert_eq!(collision.status, VaultFileRenameStatus::Exists);
        assert_eq!(
            Sha256::digest(fs::read(root.join("Media/Existing.pdf")).unwrap()),
            existing_hash
        );
        let directory = metadata_directory(&snapshot, "Media").unwrap();
        let no_replace = rename_without_replacing(
            &directory,
            OsStr::new("Guide final.pdf"),
            "Existing.pdf",
            guide.size,
            guide.modified,
            guide.identity.as_deref().unwrap(),
        );
        assert_eq!(no_replace.unwrap_err().kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(
            Sha256::digest(fs::read(root.join("Media/Existing.pdf")).unwrap()),
            existing_hash
        );

        drop(directory);
        fs::write(
            root.join("Media/Guide final.pdf"),
            b"externally changed bytes",
        )
        .unwrap();
        let stale = rename_file(
            &snapshot,
            "Media/Guide final.pdf",
            "Stale target.pdf",
            guide.size,
            guide.modified,
            guide.identity.as_deref(),
        );
        assert_eq!(stale.status, VaultFileRenameStatus::Stale);
        assert!(root.join("Media/Guide final.pdf").exists());
        assert!(!root.join("Media/Stale target.pdf").exists());

        drop(snapshot);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn offline_placeholder_is_refused_without_changing_its_bytes() {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::{SetFileAttributesW, FILE_FLAGS_AND_ATTRIBUTES};

        let root = test_root("rename-offline-placeholder");
        fs::create_dir_all(root.join("Media")).unwrap();
        let source = root.join("Media/OnlineOnly.wav");
        fs::write(&source, b"synthetic online-only audio bytes\0\xff").unwrap();
        let original_hash = Sha256::digest(fs::read(&source).unwrap());
        let snapshot = snapshot_for(&root, 121);
        let listed = list_page(&snapshot, "Media", None, None);
        let placeholder = listed.entries.first().unwrap();
        let wide_source: Vec<u16> = source
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        unsafe {
            SetFileAttributesW(
                PCWSTR(wide_source.as_ptr()),
                FILE_FLAGS_AND_ATTRIBUTES(FILE_ATTRIBUTE_OFFLINE),
            )
            .unwrap();
        }
        let renamed = rename_file(
            &snapshot,
            "Media/OnlineOnly.wav",
            "Renamed.wav",
            placeholder.size,
            placeholder.modified,
            placeholder.identity.as_deref(),
        );
        assert_eq!(renamed.status, VaultFileRenameStatus::Unavailable);
        assert!(source.exists());
        assert!(!root.join("Media/Renamed.wav").exists());

        drop(snapshot);
        let wide_target: Vec<u16> = source
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        unsafe {
            SetFileAttributesW(
                PCWSTR(wide_target.as_ptr()),
                FILE_FLAGS_AND_ATTRIBUTES(0x80),
            )
            .unwrap();
        }
        assert_eq!(Sha256::digest(fs::read(&source).unwrap()), original_hash);
        fs::remove_dir_all(root).unwrap();
    }

    fn snapshot_for(root: &Path, generation: u64) -> CatalogSnapshot {
        let real_root = dunce::canonicalize(root).unwrap();
        let metadata_root = Some(open_root(&real_root).unwrap());
        CatalogSnapshot {
            real_root,
            generation,
            metadata_root,
        }
    }

    #[test]
    fn pages_only_immediate_files_and_directories_and_exclude_protected_entries() {
        let root = test_root("children");
        fs::create_dir(root.join("Empty")).unwrap();
        fs::create_dir_all(root.join("media-only")).unwrap();
        fs::write(root.join("media-only/photo.png"), b"image bytes").unwrap();
        fs::create_dir_all(root.join("nested/deeper")).unwrap();
        fs::write(root.join("nested/child.bin"), b"child").unwrap();
        fs::write(root.join("asset"), b"no extension").unwrap();
        fs::write(root.join("note.MD"), b"note").unwrap();
        fs::write(root.join("board.CANVAS"), b"canvas").unwrap();
        fs::create_dir(root.join(".morrow")).unwrap();
        fs::create_dir(root.join(".trash")).unwrap();
        fs::write(root.join(".hidden.png"), b"hidden").unwrap();
        fs::write(root.join(".morrow-tmp-writing"), b"temp").unwrap();
        fs::write(root.join("asset.morrow-move-stage"), b"temp").unwrap();
        let snapshot = snapshot_for(&root, 41);

        let page = list_page(&snapshot, "", None, Some(500));
        assert_eq!(page.status, FilePageStatus::Ready);
        assert_eq!(
            page.entries
                .iter()
                .map(|entry| entry.name.as_str())
                .collect::<Vec<_>>(),
            vec!["Empty", "asset", "media-only", "nested"]
        );
        assert_eq!(page.entries[1].kind, "file");
        assert_eq!(page.entries[1].size, Some(12));
        assert_eq!(page.entries[0].kind, "folder");
        assert_eq!(page.entries[0].size, None);
        assert_eq!(
            list_page(&snapshot, "Empty", None, None).status,
            FilePageStatus::Empty
        );
        let nested = list_page(&snapshot, "nested", None, None);
        assert_eq!(nested.entries.len(), 2);
        assert_eq!(nested.entries[0].name, "child.bin");
        assert_eq!(nested.entries[1].name, "deeper");
        assert_eq!(
            list_page(&snapshot, ".morrow", None, None).status,
            FilePageStatus::Blocked
        );
        assert_eq!(
            list_page(&snapshot, "../outside", None, None).status,
            FilePageStatus::Blocked
        );
        assert_eq!(
            list_page(&snapshot, "asset", None, None).status,
            FilePageStatus::Blocked
        );

        drop(snapshot);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pages_are_bounded_to_200_and_cursor_returns_the_remaining_five_once() {
        let root = test_root("pages-205");
        for number in 0..204 {
            fs::write(root.join(format!("item-{number:03}.bin")), b"").unwrap();
        }
        fs::create_dir(root.join("media-only")).unwrap();
        fs::write(root.join("media-only/photo.png"), b"image").unwrap();
        fs::write(root.join("note.md"), b"markdown must not appear").unwrap();
        fs::write(root.join("board.canvas"), b"canvas must not appear").unwrap();
        fs::create_dir_all(root.join(".morrow")).unwrap();
        fs::write(root.join(".morrow/config.json"), b"protected").unwrap();
        fs::create_dir_all(root.join(".trash")).unwrap();
        fs::write(root.join(".trash/removed.pdf"), b"protected").unwrap();
        fs::write(root.join(".hidden.psd"), b"protected").unwrap();
        fs::write(root.join(".morrow-tmp-active"), b"protected").unwrap();

        let snapshot = snapshot_for(&root, 92);
        let first = list_page(&snapshot, "", None, Some(999));
        let repeated = list_page(&snapshot, "", None, Some(999));
        assert_eq!(first.status, FilePageStatus::Ready);
        assert_eq!(first.entries.len(), MAX_PAGE_SIZE);
        assert_eq!(first.entries[0].name, "item-000.bin");
        assert_eq!(first.entries[199].name, "item-199.bin");
        assert_eq!(
            first
                .entries
                .iter()
                .map(|entry| &entry.name)
                .collect::<Vec<_>>(),
            repeated
                .entries
                .iter()
                .map(|entry| &entry.name)
                .collect::<Vec<_>>()
        );
        let cursor = first.next_cursor.as_deref().unwrap();
        let second = list_page(&snapshot, "", Some(cursor), Some(200));
        assert_eq!(second.status, FilePageStatus::Ready);
        assert_eq!(second.entries.len(), 5);
        assert_eq!(
            second
                .entries
                .iter()
                .map(|entry| entry.name.as_str())
                .collect::<Vec<_>>(),
            vec![
                "item-200.bin",
                "item-201.bin",
                "item-202.bin",
                "item-203.bin",
                "media-only"
            ]
        );
        assert!(second.next_cursor.is_none());
        let names: Vec<&str> = first
            .entries
            .iter()
            .chain(second.entries.iter())
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(names.len(), 205);
        assert_eq!(names.iter().copied().collect::<HashSet<_>>().len(), 205);
        assert!(!names
            .iter()
            .any(|name| name.ends_with(".md") || name.ends_with(".canvas")));
        assert!(!names
            .iter()
            .any(|name| name.starts_with('.') || name.contains("morrow-tmp")));

        let next_generation = snapshot_for(&root, 93);
        assert_eq!(
            list_page(&next_generation, "", Some(cursor), Some(200)).status,
            FilePageStatus::Stale
        );
        assert_eq!(
            list_page(&snapshot, "media-only", Some(cursor), Some(200)).status,
            FilePageStatus::Blocked
        );
        assert_eq!(
            list_page(&snapshot, "", Some("not-a-cursor"), Some(200)).status,
            FilePageStatus::Blocked
        );

        drop(next_generation);
        drop(snapshot);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn file_actions_validate_supported_regular_files_before_calling_the_injected_launcher() {
        let root = test_root("file-actions");
        let outside = test_root("file-actions-outside");
        fs::write(root.join("Manual.DOCX"), b"synthetic docx").unwrap();
        fs::write(root.join("Artwork.PSD"), b"synthetic psd").unwrap();
        fs::create_dir(root.join("Folder.PSD")).unwrap();
        fs::write(root.join("archive.zip"), b"synthetic archive").unwrap();
        fs::write(root.join("program.exe"), b"not a document").unwrap();
        fs::write(outside.join("outside.docx"), b"outside the vault").unwrap();
        let alias = root.join("Alias.docx");
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.join("outside.docx"), &alias).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_file(outside.join("outside.docx"), &alias).unwrap();

        let snapshot = snapshot_for(&root, 117);
        let mut launches = Vec::new();
        let opened = act_on_file(
            &snapshot,
            "Manual.DOCX",
            VaultFileAction::Open,
            |path, action| {
                launches.push((path.to_path_buf(), action));
                Ok(())
            },
        );
        assert_eq!(opened.status, VaultFileActionStatus::Opened);
        assert_eq!(opened.generation, 117);
        assert_eq!(
            launches,
            vec![(root.join("Manual.DOCX"), VaultFileAction::Open)]
        );

        let revealed = act_on_file(
            &snapshot,
            "Artwork.PSD",
            VaultFileAction::Reveal,
            |path, action| {
                launches.push((path.to_path_buf(), action));
                Ok(())
            },
        );
        assert_eq!(revealed.status, VaultFileActionStatus::Revealed);
        assert_eq!(
            launches[1],
            (root.join("Artwork.PSD"), VaultFileAction::Reveal)
        );

        let archive = act_on_file(&snapshot, "archive.zip", VaultFileAction::Open, |_, _| {
            Ok(())
        });
        assert_eq!(archive.status, VaultFileActionStatus::Opened);

        let blocked_paths = [
            ("program.exe", VaultFileActionStatus::InvalidResource),
            ("Folder.PSD", VaultFileActionStatus::InvalidResource),
            ("Alias.docx", VaultFileActionStatus::Blocked),
            ("manual.docx", VaultFileActionStatus::Blocked),
            ("../outside/outside.docx", VaultFileActionStatus::Blocked),
            (".hidden.docx", VaultFileActionStatus::Blocked),
            ("missing.docx", VaultFileActionStatus::NotFound),
        ];
        for (path, status) in blocked_paths {
            let result = act_on_file(&snapshot, path, VaultFileAction::Open, |_, _| {
                launches.push((PathBuf::new(), VaultFileAction::Open));
                Ok(())
            });
            assert_eq!(result.status, status, "unexpected action result for {path}");
        }
        assert_eq!(launches.len(), 2, "invalid paths never reach the launcher");

        #[cfg(windows)]
        let no_association =
            act_on_file(&snapshot, "Manual.DOCX", VaultFileAction::Open, |_, _| {
                Err(io::Error::from_raw_os_error(1155))
            });
        assert_eq!(no_association.status, VaultFileActionStatus::NoAssociation);
        assert_eq!(
            serde_json::to_value(&no_association).unwrap(),
            serde_json::json!({ "generation": 117, "status": "noAssociation" })
        );

        drop(snapshot);
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn file_action_forwards_only_the_selected_application_after_path_validation() {
        let root = test_root("application-action");
        fs::write(root.join("Manual.docx"), b"synthetic docx").unwrap();
        let snapshot = snapshot_for(&root, 118);
        let application = r"C:\Apps\Writer.exe";
        let mut launch = None;
        let result = act_on_file_with_application(
            &snapshot,
            "Manual.docx",
            VaultFileAction::Open,
            Some(application),
            |path, action, selected| {
                launch = Some((path.to_path_buf(), action, selected.map(str::to_string)));
                Ok(())
            },
        );
        assert_eq!(result.status, VaultFileActionStatus::Opened);
        assert_eq!(result.generation, 118);
        assert_eq!(
            launch,
            Some((
                root.join("Manual.docx"),
                VaultFileAction::Open,
                Some(application.to_string()),
            ))
        );

        let unavailable = act_on_file_with_application(
            &snapshot,
            "Manual.docx",
            VaultFileAction::Open,
            Some(application),
            |_, _, _| {
                Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "association disappeared",
                ))
            },
        );
        assert_eq!(unavailable.status, VaultFileActionStatus::Unavailable);

        drop(snapshot);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn file_actions_validate_and_pin_supported_files_on_unix() {
        let root = test_root("file-actions-unix-pin");
        fs::write(root.join("Manual.DOCX"), b"synthetic docx").unwrap();
        fs::write(root.join("program.exe"), b"not a document").unwrap();
        std::os::unix::fs::symlink(root.join("Manual.DOCX"), root.join("Alias.DOCX")).unwrap();
        let snapshot = snapshot_for(&root, 117);
        let mut launches = Vec::new();
        let result = act_on_file(
            &snapshot,
            "Manual.DOCX",
            VaultFileAction::Open,
            |path, action| {
                launches.push((path.to_path_buf(), action));
                Ok(())
            },
        );
        assert_eq!(result.status, VaultFileActionStatus::Opened);
        assert_eq!(result.generation, 117);
        assert_eq!(
            launches,
            vec![(root.join("Manual.DOCX"), VaultFileAction::Open)]
        );

        let executable = act_on_file(&snapshot, "program.exe", VaultFileAction::Open, |_, _| {
            launches.push((PathBuf::new(), VaultFileAction::Open));
            Ok(())
        });
        assert_eq!(executable.status, VaultFileActionStatus::InvalidResource);
        #[cfg(unix)]
        {
            let alias = act_on_file(&snapshot, "Alias.DOCX", VaultFileAction::Open, |_, _| {
                launches.push((PathBuf::new(), VaultFileAction::Open));
                Ok(())
            });
            assert_eq!(alias.status, VaultFileActionStatus::Blocked);
        }
        assert_eq!(launches.len(), 1);
        drop(snapshot);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_file_id_comparison_uses_all_128_bits_and_propagates_errors() {
        let first = WindowsFileIdentity {
            volume_serial_number: 7,
            file_id: [0; 16],
        };
        let mut different_high_half = [0; 16];
        different_high_half[15] = 1;
        let second = WindowsFileIdentity {
            volume_serial_number: 7,
            file_id: different_high_half,
        };

        assert!(compare_windows_file_id_results(Ok(first), Ok(first)).unwrap());
        assert!(!compare_windows_file_id_results(Ok(first), Ok(second)).unwrap());
        assert!(!compare_windows_file_id_results(
            Ok(first),
            Ok(WindowsFileIdentity {
                volume_serial_number: 8,
                file_id: first.file_id,
            })
        )
        .unwrap());
        let error = compare_windows_file_id_results(
            Ok(first),
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "synthetic FileIdInfo failure",
            )),
        )
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::Unsupported);
    }

    #[cfg(windows)]
    #[test]
    fn windows_file_id_info_reads_stable_ids_from_temp_ntfs_handles() {
        let root = test_root("file-id-info-ntfs");
        fs::write(root.join("first.docx"), b"synthetic first file").unwrap();
        fs::write(root.join("second.docx"), b"synthetic second file").unwrap();
        let real_root = dunce::canonicalize(&root).unwrap();
        let directory = open_root(&real_root).unwrap();
        let first = directory.open("first.docx").unwrap();
        let first_again = directory.open("first.docx").unwrap();
        let second = directory.open("second.docx").unwrap();
        let first_id = windows_file_identity(HANDLE(first.as_raw_handle())).unwrap();
        let first_again_id = windows_file_identity(HANDLE(first_again.as_raw_handle())).unwrap();
        let second_id = windows_file_identity(HANDLE(second.as_raw_handle())).unwrap();

        assert_eq!(first_id, first_again_id);
        assert_ne!(first_id, second_id);
        drop((first, first_again, second, directory));
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_launcher_receives_the_capability_pinned_file_and_refusals_never_launch() {
        fn identity(path: &Path) -> WindowsFileIdentity {
            let parent =
                CapabilityDir::open_ambient_dir(path.parent().unwrap(), ambient_authority())
                    .unwrap();
            let file = parent.open(path.file_name().unwrap()).unwrap();
            windows_file_identity(HANDLE(file.as_raw_handle())).unwrap()
        }

        let parent = test_root("windows-action-binding");
        let outside = test_root("windows-action-binding-outside");
        let changed_parent = test_root("windows-action-binding-changed");
        let root_a = parent.join("vault-a");
        let root_b = parent.join("vault-b");
        fs::create_dir(&root_a).unwrap();
        fs::create_dir(&root_b).unwrap();
        let file_a = root_a.join("Manual.DOCX");
        let file_b = root_b.join("Manual.DOCX");
        fs::write(&file_a, b"synthetic vault A document").unwrap();
        fs::write(&file_b, b"synthetic vault B document").unwrap();
        fs::write(outside.join("outside.docx"), b"outside capability").unwrap();
        std::os::windows::fs::symlink_file(outside.join("outside.docx"), root_a.join("Alias.docx"))
            .unwrap();

        let snapshot_a = snapshot_for(&root_a, 445);
        let snapshot_b = snapshot_for(&root_b, 446);
        let changed_root = changed_parent.join("vault-c");
        fs::create_dir(&changed_root).unwrap();
        fs::write(
            changed_root.join("Manual.DOCX"),
            b"original capability root",
        )
        .unwrap();
        let mut snapshot_changed = snapshot_for(&changed_root, 447);
        let replacement_root = changed_parent.join("replacement").join("vault-c");
        fs::create_dir_all(&replacement_root).unwrap();
        fs::write(
            replacement_root.join("Manual.DOCX"),
            b"replacement at old path",
        )
        .unwrap();
        // Model a redirected lexical root while retaining the capability captured before it.
        snapshot_changed.real_root = dunce::canonicalize(&replacement_root).unwrap();
        let identity_a = identity(&file_a);
        let identity_b = identity(&file_b);
        assert_ne!(identity_a, identity_b);
        let parent_moved = parent.with_file_name(format!(
            "{}-moved",
            parent.file_name().unwrap().to_string_lossy()
        ));
        let mut launches = Vec::new();

        let opened_a = act_on_file(
            &snapshot_a,
            "Manual.DOCX",
            VaultFileAction::Open,
            |path, action| {
                launches.push(path.to_path_buf());
                assert_eq!(action, VaultFileAction::Open);
                assert_eq!(path, file_a);
                assert_eq!(identity(path), identity_a);
                assert_eq!(fs::read(path)?, b"synthetic vault A document");
                assert!(fs::rename(path, root_a.join("moved.docx")).is_err());
                assert!(fs::rename(&parent, &parent_moved).is_err());
                Ok(())
            },
        );
        assert_eq!(opened_a.status, VaultFileActionStatus::Opened);

        let opened_b = act_on_file(
            &snapshot_b,
            "Manual.DOCX",
            VaultFileAction::Open,
            |path, action| {
                launches.push(path.to_path_buf());
                assert_eq!(action, VaultFileAction::Open);
                assert_eq!(path, file_b);
                assert_eq!(identity(path), identity_b);
                assert_eq!(fs::read(path)?, b"synthetic vault B document");
                Ok(())
            },
        );
        assert_eq!(opened_b.status, VaultFileActionStatus::Opened);

        let launched_before_refusals = launches.len();
        for (path, expected) in [
            ("Alias.docx", VaultFileActionStatus::Blocked),
            ("missing.docx", VaultFileActionStatus::NotFound),
        ] {
            let result = act_on_file(&snapshot_a, path, VaultFileAction::Open, |target, _| {
                launches.push(target.to_path_buf());
                Ok(())
            });
            assert_eq!(result.status, expected);
        }
        assert_eq!(launches, vec![file_a, file_b]);
        assert_eq!(launches.len(), launched_before_refusals);

        let changed_namespace = act_on_file(
            &snapshot_changed,
            "Manual.DOCX",
            VaultFileAction::Open,
            |target, _| {
                launches.push(target.to_path_buf());
                Ok(())
            },
        );
        assert_eq!(changed_namespace.status, VaultFileActionStatus::Blocked);
        assert_eq!(
            launches,
            vec![root_a.join("Manual.DOCX"), root_b.join("Manual.DOCX")]
        );

        drop(snapshot_a);
        drop(snapshot_b);
        drop(snapshot_changed);
        fs::remove_dir_all(parent).unwrap();
        fs::remove_dir_all(outside).unwrap();
        fs::remove_dir_all(changed_parent).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_hidden_attributes_are_filtered_from_listing_and_capability_traversal() {
        use std::os::windows::fs::MetadataExt as WindowsMetadataExt;

        let root = test_root("windows-hidden");
        let visible = root.join("visible");
        let hidden_directory = visible.join("HiddenFolder");
        fs::create_dir_all(&hidden_directory).unwrap();
        fs::write(
            hidden_directory.join("inside.bin"),
            b"hidden directory contents",
        )
        .unwrap();
        let hidden_file = root.join("plain-no-extension");
        fs::write(&hidden_file, b"hidden file contents").unwrap();

        let file_attribute_result = Command::new("attrib.exe")
            .arg("+H")
            .arg(&hidden_file)
            .status()
            .unwrap();
        assert!(
            file_attribute_result.success(),
            "attrib.exe must set Hidden on the fixture file"
        );
        let directory_attribute_result = Command::new("attrib.exe")
            .arg("+H")
            .arg(&hidden_directory)
            .status()
            .unwrap();
        assert!(
            directory_attribute_result.success(),
            "attrib.exe must set Hidden on the fixture directory"
        );

        // Prove the native fixture has Archive + Hidden (0x22) and Hidden on the directory
        // before asserting how the catalog treats either path.
        assert_eq!(
            fs::metadata(&hidden_file).unwrap().file_attributes() & 0x22,
            0x22
        );
        assert_ne!(
            fs::metadata(&hidden_directory).unwrap().file_attributes() & FILE_ATTRIBUTE_HIDDEN,
            0
        );

        let snapshot = snapshot_for(&root, 95);
        let root_page = list_page(&snapshot, "", None, None);
        assert!(root_page
            .entries
            .iter()
            .all(|entry| entry.name != "plain-no-extension"));
        assert!(root_page
            .entries
            .iter()
            .any(|entry| entry.name == "visible"));
        let visible_page = list_page(&snapshot, "visible", None, None);
        assert!(visible_page
            .entries
            .iter()
            .all(|entry| entry.name != "HiddenFolder"));
        assert_eq!(
            list_page(&snapshot, "visible/HiddenFolder", None, None).status,
            FilePageStatus::Blocked
        );

        drop(snapshot);
        let _ = Command::new("attrib.exe")
            .arg("-H")
            .arg(&hidden_file)
            .status();
        let _ = Command::new("attrib.exe")
            .arg("-H")
            .arg(&hidden_directory)
            .status();
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_temporary_markers_ignore_case_for_listing_and_traversal() {
        let root = test_root("windows-markers");
        let temp_dir = root.join("stage.MORROW-TMP-work");
        let move_dir = root.join("stage.MORROW-MOVE-work");
        fs::create_dir_all(&temp_dir).unwrap();
        fs::create_dir_all(&move_dir).unwrap();
        fs::write(temp_dir.join("media.bin"), b"temporary").unwrap();
        fs::write(move_dir.join("media.bin"), b"temporary").unwrap();

        let snapshot = snapshot_for(&root, 96);
        let page = list_page(&snapshot, "", None, None);
        assert!(page
            .entries
            .iter()
            .all(|entry| entry.name != "stage.MORROW-TMP-work"));
        assert!(page
            .entries
            .iter()
            .all(|entry| entry.name != "stage.MORROW-MOVE-work"));
        assert_eq!(
            list_page(&snapshot, "stage.MORROW-TMP-work", None, None).status,
            FilePageStatus::Blocked
        );
        assert_eq!(
            list_page(&snapshot, "stage.MORROW-MOVE-work", None, None).status,
            FilePageStatus::Blocked
        );

        drop(snapshot);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn directory_aliases_are_not_listed_or_traversed() {
        let root = test_root("alias-root");
        let outside = test_root("alias-outside");
        let visible = root.join("visible");
        fs::create_dir(&visible).unwrap();
        fs::write(outside.join("secret.bin"), b"secret").unwrap();
        let snapshot = snapshot_for(&root, 23);
        let alias = root.join("outside");
        let child_alias = visible.join("child");
        #[cfg(unix)]
        let created = {
            let root_alias = std::os::unix::fs::symlink(&outside, &alias).is_ok();
            let nested_alias = std::os::unix::fs::symlink(&outside, &child_alias).is_ok();
            root_alias && nested_alias
        };
        #[cfg(windows)]
        let created = {
            let create_junction = |link: &Path| {
                let output = Command::new("cmd.exe")
                    .args(["/C", "mklink", "/J"])
                    .arg(link)
                    .arg(&outside)
                    .output()
                    .unwrap();
                assert!(
                    output.status.success(),
                    "the native junction fixture must be created before alias assertions: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
            };
            create_junction(&alias);
            create_junction(&child_alias);
            use std::os::windows::fs::MetadataExt as WindowsMetadataExt;
            assert_ne!(
                fs::symlink_metadata(&alias).unwrap().file_attributes()
                    & FILE_ATTRIBUTE_REPARSE_POINT,
                0,
                "the test fixture must be a Windows reparse-point junction"
            );
            assert_ne!(
                fs::symlink_metadata(&child_alias)
                    .unwrap()
                    .file_attributes()
                    & FILE_ATTRIBUTE_REPARSE_POINT,
                0,
                "the child fixture must be a Windows reparse-point junction"
            );
            true
        };
        #[cfg(not(any(unix, windows)))]
        let created = false;

        #[cfg(any(unix, windows))]
        assert!(
            created,
            "the test platform must create a directory alias to exercise the guard"
        );
        if created {
            let page = list_page(&snapshot, "", None, None);
            assert!(page.entries.iter().all(|entry| entry.name != "outside"));
            assert!(is_alias(
                &snapshot
                    .metadata_root
                    .as_ref()
                    .unwrap()
                    .symlink_metadata("outside")
                    .unwrap()
            ));
            let visible_page = list_page(&snapshot, "visible", None, None);
            assert!(visible_page
                .entries
                .iter()
                .all(|entry| entry.name != "child"));
            assert_eq!(
                list_page(&snapshot, "outside", None, None).status,
                FilePageStatus::Blocked
            );
            assert_eq!(
                list_page(&snapshot, "visible/child", None, None).status,
                FilePageStatus::Blocked
            );
            drop(snapshot);
            #[cfg(windows)]
            fs::remove_dir(&child_alias).unwrap();
            #[cfg(windows)]
            fs::remove_dir(&alias).unwrap();
            #[cfg(unix)]
            fs::remove_file(&child_alias).unwrap();
            #[cfg(unix)]
            fs::remove_file(&alias).unwrap();
        }

        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }
}
