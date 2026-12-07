use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenApplication {
    pub id: String,
    pub name: String,
}

fn normalize_extension(value: &str) -> Option<String> {
    let extension = value.trim().trim_start_matches('.').to_ascii_lowercase();
    (!extension.is_empty()
        && extension.len() <= 16
        && extension
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'))
    .then_some(extension)
}

fn registered_application(applications: &[OpenApplication], selected: &str) -> bool {
    applications
        .iter()
        .any(|application| application.id.eq_ignore_ascii_case(selected))
}

#[cfg(windows)]
mod platform {
    use super::{normalize_extension, OpenApplication};
    use std::path::Path;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Shell::{
        IAssocHandler, IEnumAssocHandlers, SHAssocEnumHandlers, ASSOC_FILTER_NONE,
    };

    struct ComApartment;

    impl ComApartment {
        fn initialize() -> Result<Self, String> {
            unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
                .ok()
                .map_err(|error| error.to_string())?;
            Ok(Self)
        }
    }

    impl Drop for ComApartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    fn take_string(value: PWSTR) -> Option<String> {
        if value.0.is_null() {
            return None;
        }
        let text = unsafe { value.to_string().ok() };
        unsafe { CoTaskMemFree(Some(value.0 as *const _)) };
        text.map(|text| text.trim().to_string())
            .filter(|text| !text.is_empty())
    }

    fn handlers(extension: &str) -> Result<IEnumAssocHandlers, String> {
        let extension = format!(".{extension}");
        let wide: Vec<u16> = extension.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe { SHAssocEnumHandlers(PCWSTR(wide.as_ptr()), ASSOC_FILTER_NONE) }
            .map_err(|error| error.to_string())
    }

    fn application(handler: IAssocHandler) -> Option<OpenApplication> {
        let id = take_string(unsafe { handler.GetName().ok()? })?;
        let path = Path::new(&id);
        if !path.is_absolute() || !path.is_file() {
            return None;
        }
        let name = take_string(unsafe { handler.GetUIName().ok()? }).or_else(|| {
            path.file_stem()
                .map(|name| name.to_string_lossy().into_owned())
        })?;
        Some(OpenApplication { id, name })
    }

    pub(super) fn list(extension: &str) -> Result<Vec<OpenApplication>, String> {
        let Some(extension) = normalize_extension(extension) else {
            return Ok(Vec::new());
        };
        if !crate::vault_catalog::supports_open_extension(&extension) {
            return Ok(Vec::new());
        }
        let _apartment = ComApartment::initialize()?;
        let handlers = handlers(&extension)?;
        let mut result = Vec::new();
        loop {
            let mut next: [Option<IAssocHandler>; 1] = [None];
            let mut fetched = 0;
            if unsafe { handlers.Next(&mut next, Some(&mut fetched)) }.is_err() || fetched == 0 {
                break;
            }
            let Some(handler) = next[0].take() else {
                continue;
            };
            let Some(application) = application(handler) else {
                continue;
            };
            if result
                .iter()
                .any(|existing: &OpenApplication| existing.id.eq_ignore_ascii_case(&application.id))
            {
                continue;
            }
            result.push(application);
            if result.len() >= 100 {
                break;
            }
        }
        result.sort_by(|left, right| left.name.to_lowercase().cmp(&right.name.to_lowercase()));
        Ok(result)
    }
}

#[cfg(not(windows))]
mod platform {
    use super::OpenApplication;

    pub(super) fn list(_extension: &str) -> Result<Vec<OpenApplication>, String> {
        Ok(Vec::new())
    }
}

pub fn list_for_extension(extension: &str) -> Result<Vec<OpenApplication>, String> {
    platform::list(extension)
}

pub fn is_registered_for_extension(extension: &str, application_id: &str) -> bool {
    list_for_extension(extension)
        .map(|applications| registered_application(&applications, application_id))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::{normalize_extension, registered_application, OpenApplication};

    #[test]
    fn extension_validation_accepts_only_bounded_extension_keys() {
        assert_eq!(normalize_extension(".DOCX"), Some("docx".to_string()));
        assert_eq!(normalize_extension("  psd "), Some("psd".to_string()));
        assert_eq!(normalize_extension("../outside.exe"), None);
        assert_eq!(normalize_extension("a.b"), None);
        assert_eq!(normalize_extension(""), None);
    }

    #[test]
    fn selection_must_match_a_registered_application_path() {
        let applications = vec![OpenApplication {
            id: r"C:\Apps\Writer.exe".into(),
            name: "Writer".into(),
        }];
        assert!(registered_application(&applications, r"c:\apps\writer.EXE"));
        assert!(!registered_application(&applications, r"C:\Apps\Other.exe"));
        assert!(!registered_application(&[], r"C:\Apps\Writer.exe"));
    }
}
