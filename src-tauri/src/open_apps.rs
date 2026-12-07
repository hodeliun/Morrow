use serde::Serialize;
use std::io;
use std::path::Path;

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

#[cfg(test)]
fn registered_application(applications: &[OpenApplication], selected: &str) -> bool {
    applications
        .iter()
        .any(|application| application.id.eq_ignore_ascii_case(selected))
}

fn invoke_selected_handler<T>(
    handlers: &[(OpenApplication, T)],
    selected: &str,
    target: &Path,
    invoke: impl FnOnce(&T, &Path) -> io::Result<()>,
) -> io::Result<()> {
    let Some((_, handler)) = handlers
        .iter()
        .find(|(application, _)| application.id.eq_ignore_ascii_case(selected))
    else {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "The selected application is no longer registered for this extension.",
        ));
    };
    invoke(handler, target)
}

#[cfg(windows)]
mod platform {
    use super::{invoke_selected_handler, normalize_extension, OpenApplication};
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, IBindCtx, IDataObject, COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{
        IAssocHandler, IEnumAssocHandlers, ILClone, ILFindLastID, ILRemoveLastID,
        SHAssocEnumHandlers, SHCreateDataObject, SHParseDisplayName, ASSOC_FILTER_NONE,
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

    struct ShellPidl(*mut ITEMIDLIST);

    impl Drop for ShellPidl {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CoTaskMemFree(Some(self.0.cast())) };
            }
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

    fn application(handler: &IAssocHandler) -> Option<OpenApplication> {
        let id = take_string(unsafe { handler.GetName().ok()? })?;
        if id.len() > 2048 || id.chars().any(char::is_control) {
            return None;
        }
        let name = take_string(unsafe { handler.GetUIName().ok()? }).unwrap_or_else(|| id.clone());
        Some(OpenApplication { id, name })
    }

    fn enumerate(extension: &str) -> Result<Vec<(OpenApplication, IAssocHandler)>, String> {
        let enumerator = handlers(extension)?;
        let mut result = Vec::new();
        loop {
            let mut next: [Option<IAssocHandler>; 1] = [None];
            let mut fetched = 0;
            if unsafe { enumerator.Next(&mut next, Some(&mut fetched)) }.is_err() || fetched == 0 {
                break;
            }
            let Some(handler) = next[0].take() else {
                continue;
            };
            let Some(application) = application(&handler) else {
                continue;
            };
            if result
                .iter()
                .any(|(existing, _): &(OpenApplication, IAssocHandler)| {
                    existing.id.eq_ignore_ascii_case(&application.id)
                })
            {
                continue;
            }
            result.push((application, handler));
            if result.len() >= 100 {
                break;
            }
        }
        result.sort_by(|(left, _), (right, _)| {
            left.name.to_lowercase().cmp(&right.name.to_lowercase())
        });
        Ok(result)
    }

    fn shell_data_object(target: &Path) -> io::Result<(IDataObject, ShellPidl, ShellPidl)> {
        let wide: Vec<u16> = target
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut absolute = std::ptr::null_mut();
        unsafe {
            SHParseDisplayName(
                PCWSTR(wide.as_ptr()),
                None::<&IBindCtx>,
                &mut absolute,
                0,
                None,
            )
        }
        .map_err(|error| io::Error::other(error.to_string()))?;
        let absolute = ShellPidl(absolute);
        if absolute.0.is_null() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "The selected file is missing.",
            ));
        }

        let parent = ShellPidl(unsafe { ILClone(absolute.0) });
        if parent.0.is_null() {
            return Err(io::Error::other(
                "The selected file path could not be prepared.",
            ));
        }
        if !unsafe { ILRemoveLastID(Some(parent.0)) }.as_bool() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "The selected file path is invalid.",
            ));
        }
        let child = unsafe { ILFindLastID(absolute.0) };
        if child.is_null() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "The selected file path is invalid.",
            ));
        }
        let children = [child.cast_const()];
        let data = unsafe {
            SHCreateDataObject::<_, IDataObject>(
                Some(parent.0.cast_const()),
                Some(&children),
                None::<&IDataObject>,
            )
        }
        .map_err(|error| io::Error::other(error.to_string()))?;
        Ok((data, parent, absolute))
    }

    fn invoke_handler(handler: &IAssocHandler, target: &Path) -> io::Result<()> {
        let (data, _parent, _absolute) = shell_data_object(target)?;
        unsafe { handler.Invoke(&data) }.map_err(|error| io::Error::other(error.to_string()))
    }

    pub(super) fn list(extension: &str) -> Result<Vec<OpenApplication>, String> {
        let Some(extension) = normalize_extension(extension) else {
            return Ok(Vec::new());
        };
        if !crate::vault_catalog::supports_open_extension(&extension) {
            return Ok(Vec::new());
        }
        let _apartment = ComApartment::initialize()?;
        let mut result: Vec<_> = enumerate(&extension)?
            .into_iter()
            .map(|(application, _)| application)
            .collect();
        result.sort_by(|left, right| left.name.to_lowercase().cmp(&right.name.to_lowercase()));
        Ok(result)
    }

    pub(super) fn invoke(extension: &str, application_id: &str, target: &Path) -> io::Result<()> {
        let Some(extension) = normalize_extension(extension) else {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "Unsupported file extension.",
            ));
        };
        if !crate::vault_catalog::supports_open_extension(&extension) {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "Unsupported file extension.",
            ));
        }
        let _apartment = ComApartment::initialize().map_err(io::Error::other)?;
        let handlers = enumerate(&extension).map_err(io::Error::other)?;
        invoke_selected_handler(&handlers, application_id, target, invoke_handler)
    }
}

#[cfg(not(windows))]
mod platform {
    use super::OpenApplication;
    use std::io;
    use std::path::Path;

    pub(super) fn list(_extension: &str) -> Result<Vec<OpenApplication>, String> {
        Ok(Vec::new())
    }

    pub(super) fn invoke(
        _extension: &str,
        _application_id: &str,
        _target: &Path,
    ) -> io::Result<()> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Application selection is unavailable on this platform.",
        ))
    }
}

pub fn list_for_extension(extension: &str) -> Result<Vec<OpenApplication>, String> {
    platform::list(extension)
}

pub fn invoke_for_extension(
    extension: &str,
    application_id: &str,
    target: &Path,
) -> io::Result<()> {
    platform::invoke(extension, application_id, target)
}

#[cfg(test)]
mod tests {
    use super::{
        invoke_selected_handler, normalize_extension, registered_application, OpenApplication,
    };
    use std::path::Path;

    #[test]
    fn extension_validation_accepts_only_bounded_extension_keys() {
        assert_eq!(normalize_extension(".DOCX"), Some("docx".to_string()));
        assert_eq!(normalize_extension("  psd "), Some("psd".to_string()));
        assert_eq!(normalize_extension("../outside.exe"), None);
        assert_eq!(normalize_extension("a.b"), None);
        assert_eq!(normalize_extension(""), None);
    }

    #[test]
    fn selected_handler_receives_the_exact_synthetic_path_without_launching_a_process() {
        let applications = vec![(
            OpenApplication {
                id: "OpenWith.DocumentEditor".into(),
                name: "Document editor".into(),
            },
            "registered-handler",
        )];
        let target = Path::new(r"C:\Synthetic Vault\Manual With Spaces.docx");
        let mut invoked = None;

        invoke_selected_handler(
            &applications,
            "openwith.documenteditor",
            target,
            |handler, path| {
                invoked = Some((*handler, path.to_path_buf()));
                Ok(())
            },
        )
        .unwrap();

        assert_eq!(invoked, Some(("registered-handler", target.to_path_buf())));
        assert!(registered_application(
            &[applications[0].0.clone()],
            "OPENWITH.DOCUMENTEDITOR"
        ));
    }

    #[test]
    fn unavailable_application_id_never_reaches_the_invoker() {
        let applications = vec![(
            OpenApplication {
                id: "OpenWith.DocumentEditor".into(),
                name: "Document editor".into(),
            },
            "registered-handler",
        )];
        let mut invoked = false;

        let result = invoke_selected_handler(
            &applications,
            r"C:\Synthetic\Arbitrary.exe",
            Path::new(r"C:\Synthetic Vault\Manual With Spaces.docx"),
            |_, _| {
                invoked = true;
                Ok(())
            },
        );

        assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::Unsupported);
        assert!(!invoked);
        assert!(!registered_application(
            &[applications[0].0.clone()],
            r"C:\Synthetic\Arbitrary.exe"
        ));

        let result = invoke_selected_handler(
            &applications,
            "cmd.exe",
            Path::new(r"C:\Synthetic Vault\Manual With Spaces.docx"),
            |_, _| {
                invoked = true;
                Ok(())
            },
        );
        assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::Unsupported);
        assert!(
            !invoked,
            "a command-like string is never executed as a process"
        );
    }
}
