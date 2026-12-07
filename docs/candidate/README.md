# Morrow Candidate

This artifact is a technical candidate built from the source commit recorded in `CANDIDATE-MANIFEST.json`. It is not a release. It does not publish a GitHub Release, create a tag, or receive stable-channel updates. The workflow listens only to pushes on `e003/candidate-installers` and keeps artifacts for 14 days.

## Isolated application data

The desktop candidate uses application identifier `app.morrow.desktop.candidate`. Android keeps Tauri's identifier, Gradle namespace, and Kotlin package `app.morrow` so its generated JNI and plugin registrations continue to match; the APK's install ID is `app.morrow.candidate`. Candidate settings and credentials use a `Morrow Candidate` subfolder under app-scoped data, and its new vaults stay under app data instead of using public Documents. The first run starts with an empty candidate vault list.

Use only disposable test content. Copy `DemoVault` to a new temporary folder before opening it, then select that copy in Morrow Candidate. Keep the packaged `DemoVault` unchanged so the same fixture can be reused. Do not select a personal vault or rely on a candidate profile for durable data.

## Installers

- **Windows:** choose the x64 or ARM64 NSIS installer that matches the computer. It installs for the current user as **Morrow Candidate**.
- **macOS:** open the matching Intel or Apple silicon DMG. The app is ad-hoc signed and not notarized.
- **Linux:** use the `.deb` package or the x64 AppImage.
- **Android:** install the universal APK. Each artifact is signed with a one-run candidate key; uninstall an older candidate APK before installing a later artifact. Uninstalling removes that candidate app's private profile.

The installers are for technical validation only. This pipeline does not launch the app or prove WebView/runtime behavior; on Windows, the separate WebView2 validation remains required.

## Build provenance

`CANDIDATE-MANIFEST.json` records the platform, architecture, source ref, commit and its reconciled Git tree, workflow run, application identity, and SHA-256/size of each packaged file except the manifest itself. For Android it also records the runner-only install ID, API 37.0 compile target, and build-tools 37.0.0. The generated Android override is applied only in the disposable runner checkout; stable generated sources are untouched. Keep the manifest beside the files when moving the artifact.

Automatic update checks and installs are disabled for candidates. Request a fresh candidate artifact from the reviewed `e003/candidate-installers` branch when testing a newer commit. Do not use candidate builds for everyday work.
