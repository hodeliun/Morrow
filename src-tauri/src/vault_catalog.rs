// Metadata-only access to files in the active vault. The open session supplies a directory
// capability rooted at the canonical vault path; callers never choose an absolute path.
use crate::paths::{millis, normalize};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use cap_fs_ext::{ambient_authority, DirExt};
use cap_std::fs::Dir as CapabilityDir;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering as CmpOrdering;
use std::ffi::OsString;
use std::io;
use std::path::{Component, Path, PathBuf};
#[cfg(windows)]
use std::process::Command;

const MAX_PAGE_SIZE: usize = 200;
const DEFAULT_PAGE_SIZE: usize = 100;
const MAX_CURSOR_BYTES: usize = 8192;
const MAX_CURSOR_NAME_BYTES: usize = 1024;
const MAX_RELATIVE_PATH_BYTES: usize = 4096;
const TEMP_MARK: &str = ".morrow-tmp-";
const MOVE_MARK: &str = ".morrow-move-";
#[cfg(windows)]
const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileMetadata {
    pub name: String,
    pub path: String,
    pub kind: String,
    pub size: Option<u64>,
    pub modified: Option<f64>,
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
