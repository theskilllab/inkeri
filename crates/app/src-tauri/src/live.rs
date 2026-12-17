//! Live editing of shared pages (see `inkeri_p2p::live`).
//!
//! The hub is this device's peer-to-peer node. It is started the first time
//! it is needed and not before: starting it contacts the public relays, and
//! a user who shares nothing should not be announced to anyone.

use std::path::PathBuf;

use inkeri_p2p::live::Hub;
use inkeri_p2p::net::Reach;
use serde_json::{Value, json};
use tauri::{Emitter, Manager};
use tokio::sync::OnceCell;

#[derive(Default)]
pub struct LiveState {
    hub: OnceCell<Hub>,
}

impl LiveState {
    /// Stores every shared note now, if the hub ever started.
    pub fn flush(&self) {
        if let Some(hub) = self.hub.get() {
            hub.flush();
        }
    }

    /// Looks for the other devices again after the app was suspended.
    #[cfg(mobile)]
    pub fn reconnect(&self) {
        if let Some(hub) = self.hub.get().cloned() {
            tauri::async_runtime::spawn(async move { hub.network_changed().await });
        }
    }
}

fn directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(crate::data_dir(app)?.join("live"))
}

/// Whether this device has shared or joined a page before.
fn has_shared_pages(directory: &std::path::Path) -> bool {
    std::fs::read(directory.join("pages.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Map<String, Value>>(&bytes).ok())
        .is_some_and(|pages| !pages.is_empty())
}

/// What the app asks on its own, at every start and for every page it opens,
/// answered without the node when the answer is known to be "no": using the
/// app must not start the node on a device that shares nothing.
fn answer_without_node(directory: &std::path::Path, request: &Value) -> Option<Value> {
    match request.get("op").and_then(Value::as_str) {
        Some("open") if !has_shared_pages(directory) => Some(json!({ "ok": true, "live": false })),
        Some("visitors")
            if !has_shared_pages(directory) && !directory.join("space.json").exists() =>
        {
            Some(json!({ "ok": true, "pages": {} }))
        }
        Some("space") if !directory.join("space.json").exists() => {
            Some(json!({ "ok": true, "paired": false }))
        }
        _ => None,
    }
}

/// The hub, started on first use. `Hub` is a cheap handle, so callers get
/// their own.
async fn hub(app: &tauri::AppHandle) -> Result<Hub, String> {
    let state = app.state::<LiveState>();
    let hub = state
        .inner()
        .hub
        .get_or_try_init(|| async {
            let hub = Hub::start(directory(app)?, Reach::Internet)
                .await
                .map_err(|error| error.to_string())?;
            hub.look_nearby();
            let mut events = hub.events();
            let window = app.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    match events.recv().await {
                        Ok(event) => {
                            let _ = window.emit("live", event);
                        }
                        // Missed events only mean the editor asks once more.
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                        Err(_) => break,
                    }
                }
            });
            Ok::<_, String>(hub)
        })
        .await?;
    Ok(hub.clone())
}

#[tauri::command]
pub async fn live_request(app: tauri::AppHandle, request: Value) -> Result<Value, String> {
    if app.state::<LiveState>().hub.get().is_none()
        && let Some(answer) = answer_without_node(&directory(&app)?, &request)
    {
        return Ok(answer);
    }
    Ok(hub(&app).await?.handle(&request).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_device_that_shares_nothing_is_answered_without_starting_the_node() {
        let directory =
            std::env::temp_dir().join(format!("inkeri-live-answers-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        std::fs::create_dir_all(&directory).unwrap();
        let answer = |op: &str| answer_without_node(&directory, &json!({ "op": op }));

        assert_eq!(answer("space").unwrap()["paired"], false);
        assert_eq!(answer("open").unwrap()["live"], false);
        assert_eq!(answer("visitors").unwrap()["pages"], json!({}));
        // Asked for by the user: these need the node.
        assert!(answer("info").is_none());
        assert!(answer("pair-join").is_none());

        // A paired device, and one with a shared page, must reach the others.
        std::fs::write(directory.join("space.json"), "{}").unwrap();
        assert!(answer("space").is_none());
        assert!(answer("visitors").is_none());
        std::fs::write(directory.join("pages.json"), r#"{"page":"doc"}"#).unwrap();
        assert!(answer("open").is_none());
        std::fs::remove_dir_all(&directory).unwrap();
    }
}
