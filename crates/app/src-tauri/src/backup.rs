//! Files that leave the app: every page as one local zip, or one page as org.
//!
//! The webview gathers the page sources and their archive paths from the page
//! store, then hands them here. On a computer the native save panel picks the
//! destination. On an iPad the archive goes to the app's own folder, which the
//! Files app shows as "Inkeri". No network call happens on this path.

use std::path::PathBuf;

use inkeri_store::{ExportEntry, export_zip, write_chosen_file};

/// Opens the system save panel. `None` means the user cancelled; the caller
/// then exports nothing and shows nothing.
#[cfg(desktop)]
#[tauri::command]
pub async fn pick_export_path(app: tauri::AppHandle, suggested_name: String) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;

    tauri::async_runtime::spawn_blocking(move || {
        let (kind, extension) = if suggested_name.ends_with(".org") {
            ("Org file", "org")
        } else {
            ("Zip archive", "zip")
        };
        app.dialog()
            .file()
            .set_file_name(&suggested_name)
            .add_filter(kind, &[extension])
            .blocking_save_file()
            .and_then(|path| path.into_path().ok())
    })
    .await
    .ok()
    .flatten()
    .map(|path| path.display().to_string())
}

/// The export's place in the folder the Files app shows (see `Info.ios.plist`).
#[cfg(mobile)]
#[tauri::command]
pub async fn pick_export_path(app: tauri::AppHandle, suggested_name: String) -> Option<String> {
    use tauri::Manager;

    let directory = app.path().document_dir().ok()?;
    std::fs::create_dir_all(&directory).ok()?;
    Some(directory.join(suggested_name).display().to_string())
}

/// Writes the archive to `path` and returns how many pages it holds.
#[tauri::command]
pub async fn export_to_path(path: String, entries: Vec<ExportEntry>) -> Result<usize, String> {
    let pages = entries.len();
    let bytes = tauri::async_runtime::spawn_blocking(move || export_zip(&entries))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    write_chosen_file(PathBuf::from(path), &bytes).map_err(|error| error.to_string())?;
    Ok(pages)
}

/// Writes one page, as its org text, to `path`.
#[tauri::command]
pub async fn export_page(path: String, source: String) -> Result<(), String> {
    write_chosen_file(PathBuf::from(path), source.as_bytes()).map_err(|error| error.to_string())
}

/// Shows the finished file in the platform's file manager.
#[tauri::command]
pub fn reveal_export(path: String) -> Result<(), String> {
    // Through AppKit and not the `open` command: it works in Apple's sandbox.
    #[cfg(target_os = "macos")]
    return tauri_plugin_opener::reveal_item_in_dir(path).map_err(|error| error.to_string());

    #[cfg(target_os = "windows")]
    return std::process::Command::new("explorer")
        .arg("/select,")
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string());

    #[cfg(target_os = "linux")]
    return std::process::Command::new("xdg-open")
        .arg(PathBuf::from(&path).parent().unwrap_or(path.as_ref()))
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string());

    #[cfg(mobile)]
    return Err(format!("{path} is in the Files app"));
}
