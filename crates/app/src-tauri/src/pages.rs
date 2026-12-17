//! Tauri commands for pages, journal, agenda, search and links.
//!
//! Each command forwards to [`inkeri_store::PageStore`]; the logic and its
//! tests live in `crates/store`. SQLite work runs off the UI thread.

use std::path::PathBuf;
use std::sync::Mutex;

use inkeri_store::{
    AgendaItem, AgendaQuery, Backlink, LinkResolution, PageDoc, PageStore, PageSummary, SearchHit,
};
use tauri::Manager;

type CommandResult<T> = Result<T, String>;

/// This device's pages, opened by the first command that needs them. When
/// that fails the app still starts, shows why, and the next command tries
/// again.
pub struct Pages {
    file: PathBuf,
    store: Mutex<Option<PageStore>>,
}

impl Pages {
    pub fn new(file: PathBuf) -> Self {
        Self {
            file,
            store: Mutex::new(None),
        }
    }

    fn store(&self) -> CommandResult<PageStore> {
        let mut open = self.store.lock().map_err(|error| error.to_string())?;
        if open.is_none() {
            *open = Some(PageStore::open(&self.file).map_err(|error| error.to_string())?);
        }
        Ok(open.clone().expect("opened just above"))
    }
}

fn now_seconds() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or_default()
}

async fn run<T, F>(app: tauri::AppHandle, work: F) -> CommandResult<T>
where
    T: Send + 'static,
    F: FnOnce(&PageStore) -> inkeri_store::Result<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Pages>().store()?;
        work(&store).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn list_pages(app: tauri::AppHandle) -> CommandResult<Vec<PageSummary>> {
    run(app, |store| store.list_pages()).await
}

#[tauri::command]
pub async fn open_page(app: tauri::AppHandle, note_id: String) -> CommandResult<Option<PageDoc>> {
    run(app, move |store| store.open_page(&note_id)).await
}

#[tauri::command]
pub async fn journal_page(app: tauri::AppHandle, date: String) -> CommandResult<Option<PageDoc>> {
    run(app, move |store| store.journal_page(&date)).await
}

#[tauri::command]
pub async fn create_journal(
    app: tauri::AppHandle,
    date: String,
    source: String,
) -> CommandResult<PageDoc> {
    run(app, move |store| {
        store.create_journal(&date, &source, now_seconds())
    })
    .await
}

#[tauri::command]
pub async fn save_page(
    app: tauri::AppHandle,
    note_id: String,
    source: String,
) -> CommandResult<PageDoc> {
    run(app, move |store| {
        store.save_page(&note_id, &source, now_seconds())
    })
    .await
}

#[tauri::command]
pub async fn create_page(app: tauri::AppHandle, source: String) -> CommandResult<PageDoc> {
    run(app, move |store| store.create_page(&source, now_seconds())).await
}

#[tauri::command]
pub async fn rename_page(
    app: tauri::AppHandle,
    note_id: String,
    title: String,
) -> CommandResult<PageDoc> {
    run(app, move |store| {
        store.rename_page(&note_id, &title, now_seconds())
    })
    .await
}

#[tauri::command]
pub async fn delete_page(app: tauri::AppHandle, note_id: String) -> CommandResult<()> {
    run(app, move |store| store.delete_page(&note_id)).await
}

#[tauri::command]
pub async fn agenda(app: tauri::AppHandle, query: AgendaQuery) -> CommandResult<Vec<AgendaItem>> {
    run(app, move |store| store.agenda(&query)).await
}

#[tauri::command]
pub async fn open_todos(
    app: tauri::AppHandle,
    today: Option<String>,
    limit: Option<usize>,
) -> CommandResult<Vec<AgendaItem>> {
    run(app, move |store| store.open_todos(today.as_deref(), limit)).await
}

#[tauri::command]
pub async fn recently_done(
    app: tauri::AppHandle,
    limit: Option<usize>,
) -> CommandResult<Vec<AgendaItem>> {
    run(app, move |store| store.recently_done(limit)).await
}

#[tauri::command]
pub async fn search(
    app: tauri::AppHandle,
    query: String,
    limit: Option<usize>,
) -> CommandResult<Vec<SearchHit>> {
    run(app, move |store| store.search(&query, limit)).await
}

#[tauri::command]
pub async fn backlinks(app: tauri::AppHandle, note_id: String) -> CommandResult<Vec<Backlink>> {
    run(app, move |store| store.backlinks(&note_id)).await
}

#[tauri::command]
pub async fn resolve_link(app: tauri::AppHandle, target: String) -> CommandResult<LinkResolution> {
    run(app, move |store| store.resolve_link(&target)).await
}
