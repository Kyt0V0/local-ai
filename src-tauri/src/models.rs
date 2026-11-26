use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use futures_util::StreamExt;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::{io::ReaderStream, sync::CancellationToken};
use walkdir::WalkDir;

use crate::{
    http::{describe, CANCELLED},
    AppState,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    total_memory: u64,
    cpu_count: usize,
    os: String,
    arch: String,
}

#[tauri::command(async)]
pub fn system_info() -> SystemInfo {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    SystemInfo {
        total_memory: sys.total_memory(),
        cpu_count: std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1),
        os: std::env::consts::OS.into(),
        arch: std::env::consts::ARCH.into(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryInfo {
    total: u64,
    used: u64,
    available: u64,
}

#[tauri::command(async)]
pub fn memory_info() -> MemoryInfo {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    MemoryInfo {
        total: sys.total_memory(),
        used: sys.used_memory(),
        available: sys.available_memory(),
    }
}

fn find_ollama() -> Option<PathBuf> {
    let exe = if cfg!(windows) { "ollama.exe" } else { "ollama" };
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    dirs.extend(["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin"].map(PathBuf::from));
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(Path::new(&home).join(".local/bin"));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        dirs.push(Path::new(&local).join("Programs").join("Ollama"));
    }
    dirs.into_iter().map(|d| d.join(exe)).find(|p| p.is_file())
}

#[tauri::command(async)]
pub fn start_ollama() -> Result<String, String> {
    #[cfg(target_os = "macos")]
    if Path::new("/Applications/Ollama.app").exists() {
        Command::new("open")
            .args(["-g", "-a", "Ollama"])
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok("app".into());
    }
    match find_ollama() {
        Some(bin) => {
            let mut cmd = Command::new(bin);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000);
            }
            cmd.arg("serve")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("Could not start Ollama: {e}"))?;
            Ok("serve".into())
        }
        None => Err("Ollama is not installed. Download it from https://ollama.com/download".into()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalGguf {
    path: String,
    name: String,
    size: u64,
    source: String,
}

#[tauri::command(async)]
pub fn scan_local_gguf(app: AppHandle) -> Vec<LocalGguf> {
    let Ok(home) = app.path().home_dir() else {
        return Vec::new();
    };
    let mut places: Vec<(PathBuf, &str, usize)> = vec![
        (home.join(".lmstudio/models"), "LM Studio", 6),
        (home.join(".cache/lm-studio/models"), "LM Studio", 6),
        (home.join(".cache/huggingface/hub"), "Hugging Face cache", 6),
        (home.join("Library/Application Support/Jan/data/models"), "Jan", 6),
        (home.join(".local/share/Jan/data/models"), "Jan", 6),
        (home.join("jan/models"), "Jan", 6),
        (home.join("models"), "models folder", 4),
        (home.join("Downloads"), "Downloads", 2),
    ];
    if let Ok(roaming) = app.path().data_dir() {
        places.push((roaming.join("Jan/data/models"), "Jan", 6));
    }
    if let Some(custom) = std::env::var_os("HF_HOME") {
        places.push((PathBuf::from(custom).join("hub"), "Hugging Face cache", 6));
    }
    let mut found = Vec::new();
    for (dir, source, depth) in places {
        if !dir.is_dir() {
            continue;
        }
        for entry in WalkDir::new(&dir).max_depth(depth).follow_links(true).into_iter().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let lower = name.to_lowercase();
            if !lower.ends_with(".gguf") || lower.contains("mmproj") {
                continue;
            }
            let Ok(meta) = std::fs::metadata(entry.path()) else { continue };
            if !meta.is_file() || meta.len() < 1024 * 1024 {
                continue;
            }
            let path_str = entry.path().to_string_lossy().into_owned();
            if found.iter().any(|f: &LocalGguf| f.path == path_str) {
                continue;
            }
            found.push(LocalGguf {
                path: path_str,
                name,
                size: meta.len(),
                source: source.into(),
            });
            if found.len() >= 200 {
                return found;
            }
        }
    }
    found
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ImportEvent {
    Progress {
        stage: String,
        completed: u64,
        total: u64,
    },
    Done,
    Error {
        message: String,
    },
}

struct Progress<'a> {
    ch: &'a Channel<ImportEvent>,
    stage: &'static str,
    total: u64,
    last: u64,
}

impl<'a> Progress<'a> {
    fn new(ch: &'a Channel<ImportEvent>, stage: &'static str, total: u64) -> Self {
        let p = Self { ch, stage, total, last: 0 };
        p.emit(0);
        p
    }
    fn emit(&self, completed: u64) {
        let _ = self.ch.send(ImportEvent::Progress {
            stage: self.stage.into(),
            completed,
            total: self.total,
        });
    }
    fn update(&mut self, completed: u64) {
        let step = (self.total / 100).max(1024 * 1024);
        if completed - self.last >= step || completed == self.total {
            self.last = completed;
            self.emit(completed);
        }
    }
}

pub fn direct_download_url(url: &str) -> String {
    let url = url.trim();
    if url.contains("huggingface.co/") && url.contains("/blob/") {
        return url.replacen("/blob/", "/resolve/", 1);
    }
    if url.contains("://github.com/") && url.contains("/blob/") {
        return url.replacen("/blob/", "/raw/", 1);
    }
    url.to_string()
}

fn file_name_from_url(url: &str) -> String {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let name = path.rsplit('/').next().unwrap_or("model.gguf");
    let clean: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || "-_.".contains(c) { c } else { '_' })
        .collect();
    if clean.to_lowercase().ends_with(".gguf") {
        clean
    } else {
        format!("{clean}.gguf")
    }
}

async fn download(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    ch: &Channel<ImportEvent>,
    token: &CancellationToken,
) -> Result<(), String> {
    let resp = tokio::select! {
        _ = token.cancelled() => return Err(CANCELLED.into()),
        r = client.get(url).send() => r.map_err(|e| describe(&e))?,
    };
    if !resp.status().is_success() {
        return Err(format!(
            "Download failed: the server answered {} for {url}",
            resp.status()
        ));
    }
    let total = resp.content_length().unwrap_or(0);
    let mut progress = Progress::new(ch, "download", total);
    let mut file = tokio::fs::File::create(dest).await.map_err(|e| e.to_string())?;
    let mut stream = resp.bytes_stream();
    let mut done = 0u64;
    loop {
        let next = tokio::select! {
            _ = token.cancelled() => return Err(CANCELLED.into()),
            n = stream.next() => n,
        };
        match next {
            None => break,
            Some(Err(e)) => return Err(describe(&e)),
            Some(Ok(bytes)) => {
                file.write_all(&bytes).await.map_err(|e| e.to_string())?;
                done += bytes.len() as u64;
                if total > 0 {
                    progress.update(done.min(total));
                } else if done - progress.last >= 8 * 1024 * 1024 {
                    progress.last = done;
                    progress.emit(done);
                }
            }
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;
    Ok(())
}

async fn verify_and_hash(
    path: &Path,
    ch: &Channel<ImportEvent>,
    token: &CancellationToken,
) -> Result<(String, u64), String> {
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|e| format!("Could not open {}: {e}", path.display()))?;
    let total = file.metadata().await.map_err(|e| e.to_string())?.len();
    let mut progress = Progress::new(ch, "verify", total);
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 4 * 1024 * 1024];
    let mut done = 0u64;
    loop {
        if token.is_cancelled() {
            return Err(CANCELLED.into());
        }
        let n = file.read(&mut buf).await.map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        if done == 0 && (n < 4 || &buf[..4] != b"GGUF") {
            return Err(
                "This is not a GGUF model file. Local AI imports models in GGUF format (the format used by llama.cpp, Ollama and LM Studio)."
                    .into(),
            );
        }
        hasher.update(&buf[..n]);
        done += n as u64;
        progress.update(done);
    }
    if done == 0 {
        return Err("The file is empty.".into());
    }
    let digest = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    Ok((digest, total))
}

async fn import(
    app: &AppHandle,
    client: &reqwest::Client,
    source: &str,
    name: &str,
    ollama_url: &str,
    ch: &Channel<ImportEvent>,
    token: &CancellationToken,
) -> Result<(), String> {
    let base = ollama_url.trim_end_matches('/');
    let is_url = source.starts_with("http://") || source.starts_with("https://");

    let (path, downloaded) = if is_url {
        let url = direct_download_url(source);
        let dir = crate::data_dir(app)?.join("downloads");
        tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
        let dest = dir.join(file_name_from_url(&url));
        if let Err(e) = download(client, &url, &dest, ch, token).await {
            let _ = tokio::fs::remove_file(&dest).await;
            return Err(e);
        }
        (dest, true)
    } else {
        (PathBuf::from(source), false)
    };

    let result = async {
        let (digest, size) = verify_and_hash(&path, ch, token).await?;
        let blob_url = format!("{base}/api/blobs/sha256:{digest}");

        let exists = client
            .head(&blob_url)
            .send()
            .await
            .map_err(|e| describe(&e))?
            .status()
            .is_success();

        if !exists {
            let file = tokio::fs::File::open(&path).await.map_err(|e| e.to_string())?;
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<u64>();
            let mut sent = 0u64;
            let stream = ReaderStream::with_capacity(file, 1024 * 1024).map(move |chunk| {
                if let Ok(bytes) = &chunk {
                    sent += bytes.len() as u64;
                    let _ = tx.send(sent);
                }
                chunk
            });
            let request = client
                .post(&blob_url)
                .header(reqwest::header::CONTENT_LENGTH, size)
                .body(reqwest::Body::wrap_stream(stream))
                .send();
            tokio::pin!(request);
            let mut progress = Progress::new(ch, "upload", size);
            let resp = loop {
                tokio::select! {
                    _ = token.cancelled() => return Err(CANCELLED.to_string()),
                    Some(done) = rx.recv() => progress.update(done.min(size)),
                    r = &mut request => break r.map_err(|e| describe(&e))?,
                }
            };
            if !resp.status().is_success() {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                return Err(format!("Ollama rejected the model file ({status}): {body}"));
            }
        }

        let _ = ch.send(ImportEvent::Progress {
            stage: "create".into(),
            completed: 0,
            total: 0,
        });
        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "model.gguf".into());
        let body = serde_json::json!({
            "model": name,
            "files": { file_name: format!("sha256:{digest}") },
            "stream": false,
        });
        let resp = tokio::select! {
            _ = token.cancelled() => return Err(CANCELLED.to_string()),
            r = client.post(format!("{base}/api/create"))
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body.to_string())
                .send() => r.map_err(|e| describe(&e))?,
        };
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        let error = serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from));
        if let Some(error) = error {
            return Err(format!("Ollama could not create the model: {error}"));
        }
        if !status.is_success() {
            return Err(format!("Ollama could not create the model ({status}): {text}"));
        }
        Ok(())
    }
    .await;

    if downloaded {
        let _ = tokio::fs::remove_file(&path).await;
    }
    result
}

#[tauri::command]
pub async fn import_gguf(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    source: String,
    name: String,
    ollama_url: String,
    on_event: Channel<ImportEvent>,
) -> Result<(), String> {
    let token = state.register(&id);
    let result = import(&app, &state.client, &source, &name, &ollama_url, &on_event, &token).await;
    state.finish(&id);
    let _ = match result {
        Ok(()) => on_event.send(ImportEvent::Done),
        Err(message) => on_event.send(ImportEvent::Error { message }),
    };
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_browser_links() {
        assert_eq!(
            direct_download_url("https://huggingface.co/a/b/blob/main/m.Q4_K_M.gguf"),
            "https://huggingface.co/a/b/resolve/main/m.Q4_K_M.gguf"
        );
        assert_eq!(
            direct_download_url("https://github.com/a/b/blob/main/models/m.gguf"),
            "https://github.com/a/b/raw/main/models/m.gguf"
        );
        let direct = "https://github.com/a/b/releases/download/v1/m.gguf";
        assert_eq!(direct_download_url(direct), direct);
    }

    #[test]
    fn derives_safe_file_names() {
        assert_eq!(file_name_from_url("https://x.dev/a/My%20Model.gguf?download=true"), "My_20Model.gguf");
        assert_eq!(file_name_from_url("https://x.dev/a/model"), "model.gguf");
    }
}
