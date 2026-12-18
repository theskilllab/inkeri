//! The Inkeri app: the window, the commands the editor calls, and when to
//! store what is not stored yet. The same code is the Mac, Linux and iPad
//! app; on the iPad, Xcode links this library and calls [`run`].

mod backup;
mod live;
mod pages;

use std::fs;
use std::path::PathBuf;

use tauri::Manager;

pub(crate) fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    Ok(directory)
}

/// The UI state file holds the shell preferences (sidebar, pane, theme, text
/// size). It is a small atomic JSON file next to the pages so the system cannot
/// clear it the way WKWebView may clear localStorage.
fn ui_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("ui.json"))
}

#[tauri::command]
fn load_ui(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let path = ui_path(&app)?;
    if !path.exists() {
        return Ok(None);
    }
    fs::read_to_string(path)
        .map(Some)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn save_ui(app: tauri::AppHandle, state: String) -> Result<(), String> {
    inkeri_store::atomic_write(ui_path(&app)?, &state).map_err(|error| error.to_string())
}

/// Whether a link may leave the app. The text of a page can come from someone
/// else, so only web and mail addresses do: never a file or another app.
fn may_open(url: &str) -> bool {
    url.split_once(':').is_some_and(|(scheme, _)| {
        ["http", "https", "mailto"].contains(&scheme.to_ascii_lowercase().as_str())
    })
}

/// Opens a link from a page in the browser or mail app.
#[tauri::command]
fn open_link(app: tauri::AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    if !may_open(&url) {
        return Err("only web and mail links are opened".to_owned());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().plugin(tauri_plugin_opener::init());
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_dialog::init());
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_barcode_scanner::init());
    builder
        .setup(|app| {
            let data = data_dir(app.handle()).expect("failed to create the app data directory");
            app.manage(pages::Pages::new(data.join("local.sqlite3")));
            app.manage(live::LiveState::default());
            // The bar iOS puts over the keyboard, with arrows and "Done",
            // takes a line from the text; the app's own bar hides the
            // keyboard. A window from the settings cannot be told so, hence
            // `tauri.ios.conf.json` leaves making it to this.
            #[cfg(target_os = "ios")]
            {
                let window = app.config().app.windows[0].clone();
                tauri::WebviewWindowBuilder::from_config(app.handle(), &window)?
                    .with_input_accessory_view_builder(|_| None)
                    .build()?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_ui,
            save_ui,
            open_link,
            pages::list_pages,
            pages::open_page,
            pages::journal_page,
            pages::create_journal,
            pages::save_page,
            pages::create_page,
            pages::rename_page,
            pages::delete_page,
            pages::agenda,
            pages::open_todos,
            pages::recently_done,
            pages::search,
            pages::backlinks,
            pages::resolve_link,
            backup::pick_export_path,
            backup::export_to_path,
            backup::export_page,
            backup::reveal_export,
            live::live_request
        ])
        .build(tauri::generate_context!())
        .expect("failed to run Inkeri")
        .run(|app, event| match event {
            // Shared notes are stored a moment after each change; store the
            // last ones before the process goes away.
            tauri::RunEvent::Exit => app.state::<live::LiveState>().flush(),
            // An iPad app is not told when it ends: the system suspends it in
            // the background and may remove it there.
            #[cfg(mobile)]
            tauri::RunEvent::WindowEvent {
                event: tauri::WindowEvent::Suspended,
                ..
            } => app.state::<live::LiveState>().flush(),
            // Connections do not survive a longer suspension.
            #[cfg(mobile)]
            tauri::RunEvent::WindowEvent {
                event: tauri::WindowEvent::Resumed,
                ..
            } => app.state::<live::LiveState>().reconnect(),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::may_open;

    #[test]
    fn only_web_and_mail_links_leave_the_app() {
        for url in [
            "https://example.org",
            "HTTP://example.org",
            "mailto:a@example.org",
        ] {
            assert!(may_open(url), "{url}");
        }
        for url in [
            "file:///etc/passwd",
            "/etc/passwd",
            "ssh://host",
            " https://x",
            "",
        ] {
            assert!(!may_open(url), "{url}");
        }
    }
}
