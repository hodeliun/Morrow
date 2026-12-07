// where morrow keeps its own files: the same folder the electron versions used, so the list of vaults, sync
// pairings and the assistant's settings carry over from 1.x
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static DOCUMENTS_DIR: OnceLock<PathBuf> = OnceLock::new();

// where new vaults go when the system has no documents folder of its own, as on a phone
#[allow(dead_code)]
pub fn set_documents_dir(dir: Option<PathBuf>) {
    if let Some(dir) = dir {
        let _ = std::fs::create_dir_all(&dir);
        let _ = DOCUMENTS_DIR.set(dir);
    }
}

pub fn init_data_dir(fallback: Option<PathBuf>) {
    let debug_override = (cfg!(debug_assertions))
        .then(|| std::env::var_os("MORROW_USER_DATA").map(PathBuf::from))
        .flatten();
    let dir = select_data_dir(
        debug_override,
        fallback,
        dirs::config_dir(),
        cfg!(mobile),
        cfg!(feature = "candidate"),
    );
    let _ = std::fs::create_dir_all(&dir);
    let _ = DATA_DIR.set(dir);
}

fn select_data_dir(
    debug_override: Option<PathBuf>,
    fallback: Option<PathBuf>,
    config_dir: Option<PathBuf>,
    mobile: bool,
    candidate: bool,
) -> PathBuf {
    if candidate {
        return debug_override
            .or_else(|| fallback.map(|dir| dir.join("Morrow Candidate")))
            .or_else(|| config_dir.map(|dir| dir.join("Morrow Candidate")))
            .or_else(|| dirs::home_dir().map(|dir| dir.join(".morrow-candidate")))
            .unwrap_or_else(|| std::env::temp_dir().join("morrow-candidate"));
    }

    debug_override
        // Stable mobile uses Tauri's app-scoped location; stable desktop keeps the legacy Morrow
        // directory so existing settings and vault lists carry over.
        .or_else(|| mobile.then(|| fallback.clone()).flatten())
        .or_else(|| config_dir.map(|dir| dir.join("Morrow")))
        .or(fallback)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn data_dir() -> PathBuf {
    DATA_DIR
        .get()
        .cloned()
        .unwrap_or_else(|| PathBuf::from("."))
}

#[cfg(any(feature = "candidate", test))]
pub fn candidate_documents_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("Morrow Candidate").join("Vaults")
}

pub fn documents_dir() -> PathBuf {
    DOCUMENTS_DIR
        .get()
        .cloned()
        .or_else(dirs::document_dir)
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"))
}

// resolves . and .. without touching the disk, like node's path.resolve
pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                if !out.pop() {
                    out.push(part);
                }
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

pub fn is_inside(dir: &Path, parent: &Path) -> bool {
    let dir = normalize(dir);
    let parent = normalize(parent);
    dir == parent || dir.starts_with(&parent)
}

// writes beside the target first, so a crash never leaves half a file
pub fn write_atomic_plain(target: &Path, data: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temp = target.with_file_name(format!(
        "{}.tmp",
        target
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("file")
    ));
    std::fs::write(&temp, data)?;
    std::fs::rename(&temp, target)
}

pub fn read_json(path: &Path) -> Option<serde_json::Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

pub fn millis(time: std::io::Result<std::time::SystemTime>) -> f64 {
    time.ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::select_data_dir;
    use std::path::{Path, PathBuf};

    #[test]
    fn candidate_uses_identifier_scoped_config_dir() {
        let selected = select_data_dir(
            None,
            Some(PathBuf::from("candidate-config")),
            Some(PathBuf::from("legacy-config")),
            false,
            true,
        );
        assert_eq!(selected, PathBuf::from("candidate-config/Morrow Candidate"));
    }

    #[test]
    fn candidate_falls_back_to_a_separate_directory_when_tauri_path_is_unavailable() {
        let selected = select_data_dir(None, None, Some(PathBuf::from("user-config")), false, true);
        assert_eq!(selected, PathBuf::from("user-config/Morrow Candidate"));
    }

    #[test]
    fn stable_desktop_keeps_legacy_config_dir() {
        let selected = select_data_dir(
            None,
            Some(PathBuf::from("stable-tauri-config")),
            Some(PathBuf::from("legacy-config")),
            false,
            false,
        );
        assert_eq!(selected, PathBuf::from("legacy-config/Morrow"));
    }

    #[test]
    fn debug_override_still_takes_precedence() {
        let selected = select_data_dir(
            Some(PathBuf::from("synthetic-profile")),
            Some(PathBuf::from("candidate-config")),
            Some(PathBuf::from("legacy-config")),
            false,
            true,
        );
        assert_eq!(selected, PathBuf::from("synthetic-profile"));
    }

    #[test]
    fn candidate_default_vaults_stay_below_the_app_data_folder() {
        assert_eq!(
            super::candidate_documents_dir(Path::new("app-data")),
            PathBuf::from("app-data/Morrow Candidate/Vaults")
        );
    }
}

// a name safe to save as a file on every system
pub fn safe_file_name(name: &str, fallback: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if "\\/:*?\"<>|".contains(c) || c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect();
    let trimmed: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = trimmed.chars().take(120).collect();
    if short.is_empty() {
        fallback.to_string()
    } else {
        short
    }
}
