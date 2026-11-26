use std::{collections::HashMap, error::Error as _, time::Duration};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, State};
use tokio_util::sync::CancellationToken;

use crate::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequest {
    pub url: String,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum HttpEvent {
    Head {
        status: u16,
        headers: HashMap<String, String>,
    },
    Chunk {
        data: String,
    },
    End,
    Error {
        message: String,
    },
}

pub const CANCELLED: &str = "cancelled";

pub fn describe(err: &reqwest::Error) -> String {
    let host = err
        .url()
        .map(|u| {
            let mut s = u.host_str().unwrap_or("server").to_string();
            if let Some(p) = u.port() {
                s.push_str(&format!(":{p}"));
            }
            s
        })
        .unwrap_or_else(|| "server".into());
    if err.is_connect() {
        return format!("Could not connect to {host}. Is it running?");
    }
    if err.is_timeout() {
        return format!("Request to {host} timed out.");
    }
    let mut msg = err.to_string();
    let mut source = err.source();
    while let Some(s) = source {
        msg.push_str(&format!(": {s}"));
        source = s.source();
    }
    msg
}

pub fn take_utf8(pending: &mut Vec<u8>) -> String {
    match std::str::from_utf8(pending) {
        Ok(s) => {
            let out = s.to_string();
            pending.clear();
            out
        }
        Err(e) if e.error_len().is_some() => {
            let out = String::from_utf8_lossy(pending).into_owned();
            pending.clear();
            out
        }
        Err(e) => {
            let rest = pending.split_off(e.valid_up_to());
            let out = String::from_utf8_lossy(pending).into_owned();
            *pending = rest;
            out
        }
    }
}

async fn run(
    client: &reqwest::Client,
    req: HttpRequest,
    ch: &Channel<HttpEvent>,
    token: &CancellationToken,
) -> Result<(), String> {
    if !(req.url.starts_with("http://") || req.url.starts_with("https://")) {
        return Err("Only http and https URLs are supported.".into());
    }
    let method = req.method.as_deref().unwrap_or("GET").to_uppercase();
    let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
    let mut rb = client.request(method, &req.url);
    for (k, v) in &req.headers {
        rb = rb.header(k, v);
    }
    if let Some(body) = req.body {
        rb = rb.body(body);
    }
    if let Some(secs) = req.timeout_secs {
        rb = rb.timeout(Duration::from_secs(secs));
    }

    let resp = tokio::select! {
        _ = token.cancelled() => return Err(CANCELLED.into()),
        r = rb.send() => r.map_err(|e| describe(&e))?,
    };

    let headers = resp
        .headers()
        .iter()
        .filter_map(|(k, v)| v.to_str().ok().map(|v| (k.to_string(), v.to_string())))
        .collect();
    ch.send(HttpEvent::Head {
        status: resp.status().as_u16(),
        headers,
    })
    .map_err(|e| e.to_string())?;

    let mut stream = resp.bytes_stream();
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let next = tokio::select! {
            _ = token.cancelled() => return Err(CANCELLED.into()),
            n = stream.next() => n,
        };
        match next {
            None => break,
            Some(Err(e)) => return Err(describe(&e)),
            Some(Ok(bytes)) => {
                pending.extend_from_slice(&bytes);
                let data = take_utf8(&mut pending);
                if !data.is_empty() {
                    ch.send(HttpEvent::Chunk { data }).map_err(|e| e.to_string())?;
                }
            }
        }
    }
    if !pending.is_empty() {
        let data = String::from_utf8_lossy(&pending).into_owned();
        ch.send(HttpEvent::Chunk { data }).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn http_stream(
    state: State<'_, AppState>,
    id: String,
    request: HttpRequest,
    on_event: Channel<HttpEvent>,
) -> Result<(), String> {
    let token = state.register(&id);
    let result = run(&state.client, request, &on_event, &token).await;
    state.finish(&id);
    let _ = match result {
        Ok(()) => on_event.send(HttpEvent::End),
        Err(message) => on_event.send(HttpEvent::Error { message }),
    };
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::take_utf8;

    #[test]
    fn utf8_split_across_chunks_is_preserved() {
        let text = "héllo 🌊 wörld";
        let bytes = text.as_bytes();
        for split in 0..bytes.len() {
            let mut pending = bytes[..split].to_vec();
            let mut out = take_utf8(&mut pending);
            pending.extend_from_slice(&bytes[split..]);
            out.push_str(&take_utf8(&mut pending));
            assert_eq!(out, text, "split at {split}");
            assert!(pending.is_empty());
        }
    }

    #[test]
    fn invalid_bytes_do_not_stall() {
        let mut pending = vec![b'a', 0xff, b'b'];
        let out = take_utf8(&mut pending);
        assert!(out.starts_with('a') && out.ends_with('b'));
        assert!(pending.is_empty());
    }
}
