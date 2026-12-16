//! Serves a [`Hub`] to an editor running in a browser, over a WebSocket on
//! this machine only.
//!
//! Each text message is one JSON request with an `id`; the answer carries the
//! same `id`. Messages without an `id` are the hub's events.
//!
//! Only pages served from this machine may connect. Any web page can try to
//! open a socket to `127.0.0.1`, and the browser tells us where the page came
//! from; a page from elsewhere is refused.

use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;

use crate::live::Hub;

/// Whether a page from `origin` may talk to the hub.
fn allowed(origin: &str) -> bool {
    let Some((scheme, rest)) = origin.split_once("://") else {
        return false;
    };
    let host = match rest.rsplit_once(':') {
        Some((host, port)) if port.chars().all(|c| c.is_ascii_digit()) => host,
        _ => rest,
    };
    match scheme {
        "http" | "https" => matches!(host, "localhost" | "127.0.0.1" | "[::1]"),
        // The desktop app's own pages.
        "tauri" => host == "localhost",
        _ => false,
    }
}

// The signature is the WebSocket library's.
#[allow(clippy::result_large_err)]
fn check(request: &Request, response: Response) -> Result<Response, ErrorResponse> {
    // A program that is not a browser sends no origin; it could read the
    // files directly anyway.
    let origin = request
        .headers()
        .get("origin")
        .map(|value| value.to_str().unwrap_or(""));
    match origin {
        Some(origin) if !allowed(origin) => {
            let mut refusal = ErrorResponse::new(Some("origin not allowed".to_owned()));
            *refusal.status_mut() = StatusCode::FORBIDDEN;
            Err(refusal)
        }
        _ => Ok(response),
    }
}

async fn client(hub: Hub, stream: TcpStream) {
    let Ok(socket) = tokio_tungstenite::accept_hdr_async(stream, check).await else {
        return;
    };
    let (mut sink, mut source) = socket.split();
    let (outbox, mut outgoing) = mpsc::channel::<String>(64);
    let writer = tokio::spawn(async move {
        while let Some(text) = outgoing.recv().await {
            if sink.send(Message::text(text)).await.is_err() {
                break;
            }
        }
    });
    let mut events = hub.events();
    let forward = {
        let outbox = outbox.clone();
        tokio::spawn(async move {
            loop {
                match events.recv().await {
                    Ok(event) => {
                        if outbox.send(event.to_string()).await.is_err() {
                            break;
                        }
                    }
                    // Missed events only mean the editor asks once more.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
        })
    };
    while let Some(Ok(message)) = source.next().await {
        let Message::Text(text) = message else {
            continue;
        };
        let Ok(request) = serde_json::from_str::<Value>(text.as_str()) else {
            continue;
        };
        // Joining waits on the network; other requests must not wait for it.
        let hub = hub.clone();
        let outbox = outbox.clone();
        tokio::spawn(async move {
            let mut answer = hub.handle(&request).await;
            if let Some(id) = request.get("id") {
                answer["id"] = id.clone();
            }
            let _ = outbox.send(answer.to_string()).await;
        });
    }
    forward.abort();
    writer.abort();
}

/// Accepts editors on `listener` until the task is dropped.
pub async fn serve(hub: Hub, listener: TcpListener) {
    while let Ok((stream, _)) = listener.accept().await {
        tokio::spawn(client(hub.clone(), stream));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pages_from_this_machine_may_connect() {
        for origin in [
            "http://localhost:5173",
            "http://127.0.0.1:4173",
            "http://localhost",
            "tauri://localhost",
        ] {
            assert!(allowed(origin), "{origin}");
        }
        for origin in [
            "https://example.com",
            "http://localhost.example.com",
            "http://127.0.0.1.example.com:80",
            "file://",
            "null",
            "",
        ] {
            assert!(!allowed(origin), "{origin}");
        }
    }
}
