use std::{
    fs,
    path::{Component, Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use serde::Serialize;
use tauri::State;
use tokio_util::sync::CancellationToken;
use walkdir::WalkDir;

use crate::AppState;

const MAX_READ_BYTES: u64 = 5 * 1024 * 1024;
const MAX_OUTPUT_CHARS: usize = 60_000;
const DEFAULT_READ_LINES: usize = 2000;
const MAX_SEARCH_MATCHES: usize = 200;
const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".cache",
];

fn truncate(s: String, max: usize) -> String {
    if s.len() <= max {
        return s;
    }
    let cut: String = s.chars().take(max).collect();
    if cut.len() == s.len() {
        return s;
    }
    format!("{cut}\n… [truncated: output exceeded {max} characters]")
}

fn workspace_root(workspace: &str) -> Result<PathBuf, String> {
    if workspace.trim().is_empty() {
        return Err("No workspace folder is selected.".into());
    }
    let root = fs::canonicalize(workspace)
        .map_err(|_| format!("Workspace folder not found: {workspace}"))?;
    if !root.is_dir() {
        return Err(format!("Workspace is not a folder: {workspace}"));
    }
    Ok(root)
}

pub fn resolve(workspace: &str, path: &str) -> Result<PathBuf, String> {
    let root = workspace_root(workspace)?;
    let raw = Path::new(path.trim());
    let joined = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        root.join(raw)
    };

    let mut norm = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::ParentDir => {
                norm.pop();
            }
            Component::CurDir => {}
            other => norm.push(other.as_os_str()),
        }
    }

    let mut existing = norm.clone();
    let mut tail = Vec::new();
    while !existing.exists() {
        match existing.file_name() {
            Some(name) => tail.push(name.to_owned()),
            None => break,
        }
        if !existing.pop() {
            break;
        }
    }
    let mut real = fs::canonicalize(&existing).map_err(|e| format!("{path}: {e}"))?;
    for name in tail.iter().rev() {
        real.push(name);
    }
    if !real.starts_with(&root) {
        return Err(format!(
            "Access denied: {path} is outside the workspace folder."
        ));
    }
    Ok(real)
}

fn rel(root: &Path, path: &Path) -> String {
    let r = path.strip_prefix(root).unwrap_or(path).to_string_lossy();
    if r.is_empty() {
        ".".into()
    } else {
        r.replace('\\', "/")
    }
}

fn is_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8000).any(|b| *b == 0)
}

pub fn read_file(
    workspace: &str,
    path: &str,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<String, String> {
    let real = resolve(workspace, path)?;
    let meta = fs::metadata(&real).map_err(|_| format!("File not found: {path}"))?;
    if meta.is_dir() {
        return Err(format!("{path} is a folder. Use list_directory instead."));
    }
    let document = crate::docs::is_document(path);
    let max_bytes = if document {
        crate::docs::MAX_DOC_BYTES
    } else {
        MAX_READ_BYTES
    };
    if meta.len() > max_bytes {
        return Err(format!(
            "{path} is too large to read ({} bytes). Use search_files to find the relevant part.",
            meta.len()
        ));
    }
    let bytes = fs::read(&real).map_err(|e| format!("{path}: {e}"))?;
    let text = if document {
        std::borrow::Cow::Owned(crate::docs::extract(path, &bytes)?)
    } else {
        if is_binary(&bytes) {
            return Err(format!("{path} is a binary file and cannot be read as text."));
        }
        String::from_utf8_lossy(&bytes)
    };
    let lines: Vec<&str> = text.lines().collect();
    let total = lines.len();
    let start = offset.unwrap_or(1).max(1) - 1;
    let count = limit.unwrap_or(DEFAULT_READ_LINES).max(1);
    if start >= total && total > 0 {
        return Err(format!("{path} only has {total} lines."));
    }
    let end = (start + count).min(total);
    let mut out = lines[start..end].join("\n");
    if start > 0 || end < total {
        out.push_str(&format!(
            "\n… [showing lines {}-{} of {total}]",
            start + 1,
            end
        ));
    }
    Ok(truncate(out, MAX_OUTPUT_CHARS))
}

pub fn write_file(workspace: &str, path: &str, content: &str) -> Result<String, String> {
    let root = workspace_root(workspace)?;
    let real = resolve(workspace, path)?;
    if real.is_dir() {
        return Err(format!("{path} is a folder."));
    }
    let existed = real.exists();
    if let Some(parent) = real.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{path}: {e}"))?;
    }
    fs::write(&real, content).map_err(|e| format!("{path}: {e}"))?;
    Ok(format!(
        "{} {} ({} bytes).",
        if existed { "Overwrote" } else { "Created" },
        rel(&root, &real),
        content.len()
    ))
}

pub fn edit_file(
    workspace: &str,
    path: &str,
    old: &str,
    new: &str,
    replace_all: bool,
) -> Result<String, String> {
    let root = workspace_root(workspace)?;
    let real = resolve(workspace, path)?;
    if old.is_empty() {
        return Err("old_string must not be empty. Use write_file to create a file.".into());
    }
    if old == new {
        return Err("old_string and new_string are identical.".into());
    }
    let text = fs::read_to_string(&real).map_err(|_| format!("File not found: {path}"))?;
    let (old_crlf, new_crlf);
    let (old, new) = if !text.contains(old) && text.contains("\r\n") && !old.contains('\r') {
        old_crlf = old.replace('\n', "\r\n");
        new_crlf = new.replace("\r\n", "\n").replace('\n', "\r\n");
        (old_crlf.as_str(), new_crlf.as_str())
    } else {
        (old, new)
    };
    let count = text.matches(old).count();
    if count == 0 {
        return Err(format!(
            "old_string was not found in {path}. Read the file and copy the text exactly, including whitespace."
        ));
    }
    if count > 1 && !replace_all {
        return Err(format!(
            "old_string appears {count} times in {path}. Include more surrounding text to make it unique, or set replace_all to true."
        ));
    }
    let updated = if replace_all {
        text.replace(old, new)
    } else {
        text.replacen(old, new, 1)
    };
    fs::write(&real, updated).map_err(|e| format!("{path}: {e}"))?;
    Ok(format!(
        "Edited {} ({} replacement{}).",
        rel(&root, &real),
        if replace_all { count } else { 1 },
        if replace_all && count != 1 { "s" } else { "" }
    ))
}

pub fn list_dir(workspace: &str, path: &str) -> Result<String, String> {
    let root = workspace_root(workspace)?;
    let real = resolve(workspace, if path.trim().is_empty() { "." } else { path })?;
    if !real.is_dir() {
        return Err(format!("Folder not found: {path}"));
    }
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    for item in fs::read_dir(&real).map_err(|e| format!("{path}: {e}"))? {
        let Ok(item) = item else { continue };
        let name = item.file_name().to_string_lossy().into_owned();
        match item.metadata() {
            Ok(m) if m.is_dir() => dirs.push(format!("{name}/")),
            Ok(m) => files.push(format!("{name}  ({} bytes)", m.len())),
            Err(_) => files.push(name),
        }
    }
    dirs.sort_by_key(|s| s.to_lowercase());
    files.sort_by_key(|s| s.to_lowercase());
    let total = dirs.len() + files.len();
    if total == 0 {
        return Ok(format!("{} is empty.", rel(&root, &real)));
    }
    let mut lines: Vec<String> = dirs.into_iter().chain(files).take(500).collect();
    if total > 500 {
        lines.push(format!("… [{} more entries]", total - 500));
    }
    Ok(format!("{}:\n{}", rel(&root, &real), lines.join("\n")))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
}

pub fn entries(workspace: &str, path: &str) -> Result<Vec<Entry>, String> {
    let root = workspace_root(workspace)?;
    let real = resolve(workspace, path)?;
    let mut out = Vec::new();
    for item in fs::read_dir(&real).map_err(|e| format!("{path}: {e}"))? {
        let Ok(item) = item else { continue };
        let Ok(meta) = item.metadata() else { continue };
        out.push(Entry {
            name: item.file_name().to_string_lossy().into_owned(),
            path: rel(&root, &item.path()),
            is_dir: meta.is_dir(),
            size: if meta.is_dir() { 0 } else { meta.len() },
        });
    }
    out.sort_by_key(|e| (!e.is_dir, e.name.to_lowercase()));
    out.truncate(1000);
    Ok(out)
}

fn free_name(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s, format!(".{e}")),
        _ => (name, String::new()),
    };
    (2..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .unwrap_or(first)
}

pub fn import_files(workspace: &str, dir: &str, sources: &[String]) -> Result<Vec<String>, String> {
    let root = workspace_root(workspace)?;
    let target = resolve(workspace, dir)?;
    if !target.is_dir() {
        return Err(format!("{dir} is not a folder."));
    }
    let mut added = Vec::new();
    for source in sources {
        let source = Path::new(source);
        let name = source
            .file_name()
            .ok_or_else(|| format!("Not a file: {}", source.display()))?
            .to_string_lossy()
            .into_owned();
        if !source.is_file() {
            return Err(format!("{name} is not a file."));
        }
        let dest = free_name(&target, &name);
        fs::copy(source, &dest).map_err(|e| format!("{name}: {e}"))?;
        added.push(rel(&root, &dest));
    }
    Ok(added)
}

pub fn search_files(
    workspace: &str,
    pattern: &str,
    path: Option<&str>,
    glob: Option<&str>,
) -> Result<String, String> {
    let root = workspace_root(workspace)?;
    let start = resolve(workspace, path.filter(|p| !p.trim().is_empty()).unwrap_or("."))?;
    let glob = match glob.map(str::trim).filter(|g| !g.is_empty()) {
        Some(g) => Some(glob::Pattern::new(g).map_err(|e| format!("Invalid glob: {e}"))?),
        None => None,
    };
    let pattern = pattern.trim();
    if pattern.is_empty() && glob.is_none() {
        return Err("Provide a pattern to search for, a glob to match file names, or both.".into());
    }
    let regex = if pattern.is_empty() {
        None
    } else {
        let build = |p: &str| regex::RegexBuilder::new(p).case_insensitive(true).build();
        Some(build(pattern).or_else(|_| build(&regex::escape(pattern))).map_err(|e| e.to_string())?)
    };

    let walker = WalkDir::new(&start).into_iter().filter_entry(|e| {
        e.depth() == 0
            || !(e.file_type().is_dir()
                && SKIP_DIRS.contains(&e.file_name().to_string_lossy().as_ref()))
    });

    let mut out = Vec::new();
    let mut hit_limit = false;
    'files: for entry in walker.flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        let rel_path = rel(&root, entry.path());
        if let Some(g) = &glob {
            let name = entry.file_name().to_string_lossy();
            if !(g.matches(&rel_path) || g.matches(&name)) {
                continue;
            }
        }
        let Some(regex) = &regex else {
            out.push(rel_path);
            if out.len() >= MAX_SEARCH_MATCHES {
                hit_limit = true;
                break;
            }
            continue;
        };
        if entry.metadata().map(|m| m.len() > 1024 * 1024).unwrap_or(true) {
            continue;
        }
        let Ok(bytes) = fs::read(entry.path()) else { continue };
        if is_binary(&bytes) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        for (i, line) in text.lines().enumerate() {
            if regex.is_match(line) {
                let shown: String = line.trim().chars().take(300).collect();
                out.push(format!("{rel_path}:{}: {shown}", i + 1));
                if out.len() >= MAX_SEARCH_MATCHES {
                    hit_limit = true;
                    break 'files;
                }
            }
        }
    }
    if out.is_empty() {
        return Ok("No matches found.".into());
    }
    let mut text = out.join("\n");
    if hit_limit {
        text.push_str(&format!(
            "\n… [stopped at {MAX_SEARCH_MATCHES} results; narrow the search]"
        ));
    }
    Ok(truncate(text, MAX_OUTPUT_CHARS))
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CommandOutput {
    pub exit_code: Option<i32>,
    pub output: String,
    pub timed_out: bool,
    pub cancelled: bool,
}

fn plain_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if !rest.starts_with("UNC") {
                return PathBuf::from(rest);
            }
        }
    }
    path.to_path_buf()
}

fn shell_command(command: &str) -> tokio::process::Command {
    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
        let mut c = tokio::process::Command::new(shell);
        c.arg("-lc").arg(command);
        c.process_group(0);
        c
    }
    #[cfg(windows)]
    {
        let mut c = tokio::process::Command::new("powershell.exe");
        c.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command]);
        c.creation_flags(0x0800_0000);
        c
    }
    #[cfg(not(any(unix, windows)))]
    {
        let mut c = tokio::process::Command::new("sh");
        c.arg("-c").arg(command);
        c
    }
}

fn kill_tree(pid: Option<u32>) {
    let Some(pid) = pid else { return };
    #[cfg(unix)]
    unsafe {
        libc::killpg(pid as i32, libc::SIGKILL);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x0800_0000)
            .output();
    }
    #[cfg(not(any(unix, windows)))]
    let _ = pid;
}

type Shared = std::sync::Arc<std::sync::Mutex<Vec<u8>>>;

fn collect_pipe<R>(pipe: Option<R>) -> (Shared, tokio::task::JoinHandle<()>)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    use tokio::io::AsyncReadExt;
    let shared: Shared = Default::default();
    let sink = shared.clone();
    let task = tokio::spawn(async move {
        let Some(mut pipe) = pipe else { return };
        let mut chunk = [0u8; 8192];
        loop {
            match pipe.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let mut buf = sink.lock().unwrap();
                    if buf.len() < 4 * 1024 * 1024 {
                        buf.extend_from_slice(&chunk[..n]);
                    }
                }
            }
        }
    });
    (shared, task)
}

pub async fn exec(
    workspace: &str,
    command: &str,
    timeout_secs: u64,
    token: &CancellationToken,
) -> Result<CommandOutput, String> {
    let root = workspace_root(workspace)?;
    if command.trim().is_empty() {
        return Err("No command given.".into());
    }

    let mut cmd = shell_command(command);
    cmd.current_dir(plain_path(&root))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd.spawn().map_err(|e| format!("Could not start command: {e}"))?;
    let pid = child.id();
    let (out_buf, mut out_task) = collect_pipe(child.stdout.take());
    let (err_buf, mut err_task) = collect_pipe(child.stderr.take());
    let timeout = Duration::from_secs(timeout_secs.clamp(1, 600));

    enum Outcome {
        Done(std::io::Result<std::process::ExitStatus>),
        TimedOut,
        Cancelled,
    }
    let outcome = tokio::select! {
        s = child.wait() => Outcome::Done(s),
        _ = tokio::time::sleep(timeout) => Outcome::TimedOut,
        _ = token.cancelled() => Outcome::Cancelled,
    };
    if !matches!(outcome, Outcome::Done(_)) {
        kill_tree(pid);
        let _ = child.kill().await;
    }

    let grace = tokio::time::sleep(Duration::from_secs(2));
    tokio::pin!(grace);
    let (mut out_done, mut err_done) = (false, false);
    while !(out_done && err_done) {
        tokio::select! {
            _ = &mut out_task, if !out_done => out_done = true,
            _ = &mut err_task, if !err_done => err_done = true,
            _ = &mut grace => break,
        }
    }
    out_task.abort();
    err_task.abort();
    let out = std::mem::take(&mut *out_buf.lock().unwrap());
    let err = std::mem::take(&mut *err_buf.lock().unwrap());
    let mut text = String::from_utf8_lossy(&out).into_owned();
    let err = String::from_utf8_lossy(&err);
    if !err.trim().is_empty() {
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(&err);
    }
    let text = truncate(text, 30_000);

    match outcome {
        Outcome::Done(status) => Ok(CommandOutput {
            exit_code: status.map_err(|e| e.to_string())?.code(),
            output: text,
            timed_out: false,
            cancelled: false,
        }),
        other => {
            let timed_out = matches!(other, Outcome::TimedOut);
            let note = if timed_out {
                format!("Command timed out after {} seconds and was stopped.", timeout.as_secs())
            } else {
                "Command was cancelled.".to_string()
            };
            Ok(CommandOutput {
                exit_code: None,
                output: if text.trim().is_empty() { note } else { format!("{}\n\n[{note}]", text.trim_end()) },
                timed_out,
                cancelled: !timed_out,
            })
        }
    }
}

#[tauri::command(async)]
pub fn fs_read(
    workspace: String,
    path: String,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<String, String> {
    read_file(&workspace, &path, offset, limit)
}

#[tauri::command(async)]
pub fn fs_write(workspace: String, path: String, content: String) -> Result<String, String> {
    write_file(&workspace, &path, &content)
}

#[tauri::command(async)]
pub fn fs_edit(
    workspace: String,
    path: String,
    old_string: String,
    new_string: String,
    replace_all: Option<bool>,
) -> Result<String, String> {
    edit_file(
        &workspace,
        &path,
        &old_string,
        &new_string,
        replace_all.unwrap_or(false),
    )
}

#[tauri::command(async)]
pub fn fs_list(workspace: String, path: Option<String>) -> Result<String, String> {
    list_dir(&workspace, path.as_deref().unwrap_or("."))
}

#[tauri::command(async)]
pub fn fs_entries(workspace: String, path: Option<String>) -> Result<Vec<Entry>, String> {
    entries(&workspace, path.as_deref().unwrap_or("."))
}

#[tauri::command(async)]
pub fn fs_import(
    workspace: String,
    path: Option<String>,
    sources: Vec<String>,
) -> Result<Vec<String>, String> {
    import_files(&workspace, path.as_deref().unwrap_or("."), &sources)
}

#[tauri::command(async)]
pub fn fs_search(
    workspace: String,
    pattern: Option<String>,
    path: Option<String>,
    glob: Option<String>,
) -> Result<String, String> {
    search_files(
        &workspace,
        pattern.as_deref().unwrap_or(""),
        path.as_deref(),
        glob.as_deref(),
    )
}

#[tauri::command]
pub async fn run_command(
    state: State<'_, AppState>,
    id: String,
    workspace: String,
    command: String,
    timeout_secs: Option<u64>,
) -> Result<CommandOutput, String> {
    let token = state.register(&id);
    let result = exec(&workspace, &command, timeout_secs.unwrap_or(120), &token).await;
    state.finish(&id);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_ws(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("localai-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/main.txt"), "alpha\nbeta\ngamma\nbeta again\n").unwrap();
        dir
    }

    #[test]
    fn confines_paths_to_workspace() {
        let ws = temp_ws("confine");
        let w = ws.to_str().unwrap();
        assert!(resolve(w, "src/main.txt").is_ok());
        assert!(resolve(w, "new/dir/file.txt").is_ok());
        assert!(resolve(w, "../outside.txt").is_err());
        assert!(resolve(w, "src/../../outside.txt").is_err());
        #[cfg(unix)]
        assert!(resolve(w, "/etc/passwd").is_err());
        assert!(resolve(w, ws.join("src/main.txt").to_str().unwrap()).is_ok());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/etc", ws.join("escape")).unwrap();
            assert!(resolve(w, "escape/passwd").is_err());
            assert!(read_file(w, "escape/passwd", None, None).is_err());
        }
        fs::remove_dir_all(ws).unwrap();
    }

    #[test]
    fn read_write_edit_list_search() {
        let ws = temp_ws("rw");
        let w = ws.to_str().unwrap();

        assert_eq!(read_file(w, "src/main.txt", None, None).unwrap(), "alpha\nbeta\ngamma\nbeta again");
        let part = read_file(w, "src/main.txt", Some(2), Some(1)).unwrap();
        assert!(part.starts_with("beta\n") && part.contains("lines 2-2 of 4"));
        assert!(read_file(w, "missing.txt", None, None).is_err());

        assert!(write_file(w, "notes/todo.md", "- one\n").unwrap().starts_with("Created notes/todo.md"));
        assert!(write_file(w, "notes/todo.md", "- two\n").unwrap().starts_with("Overwrote"));
        assert!(write_file(w, "../evil.txt", "x").is_err());

        assert!(edit_file(w, "src/main.txt", "beta", "BETA", false).is_err());
        assert!(edit_file(w, "src/main.txt", "nope", "x", false).is_err());
        edit_file(w, "src/main.txt", "gamma", "GAMMA", false).unwrap();
        edit_file(w, "src/main.txt", "beta", "B", true).unwrap();
        assert_eq!(fs::read_to_string(ws.join("src/main.txt")).unwrap(), "alpha\nB\nGAMMA\nB again\n");

        fs::write(ws.join("crlf.txt"), "one\r\ntwo\r\nthree\r\n").unwrap();
        edit_file(w, "crlf.txt", "one\ntwo", "1\n2", false).unwrap();
        assert_eq!(fs::read_to_string(ws.join("crlf.txt")).unwrap(), "1\r\n2\r\nthree\r\n");
        fs::remove_file(ws.join("crlf.txt")).unwrap();

        fs::write(ws.join("report.docx"), crate::docs::tests::sample_docx()).unwrap();
        let doc = read_file(w, "report.docx", None, None).unwrap();
        assert!(doc.starts_with("Quarterly report\nProfit & loss"), "{doc}");
        let doc_part = read_file(w, "report.docx", Some(3), Some(1)).unwrap();
        assert!(doc_part.starts_with("North") && doc_part.contains("lines 3-3 of 4"), "{doc_part}");
        fs::write(ws.join("paper.pdf"), crate::docs::tests::sample_pdf("Hello PDF world")).unwrap();
        assert!(read_file(w, "paper.pdf", None, None).unwrap().contains("Hello PDF world"));
        fs::write(ws.join("bad.pdf"), [0u8, 1, 2]).unwrap();
        assert!(read_file(w, "bad.pdf", None, None).unwrap_err().contains("Could not read bad.pdf"));
        for f in ["report.docx", "paper.pdf", "bad.pdf"] {
            fs::remove_file(ws.join(f)).unwrap();
        }

        let outside = ws.with_extension("outside.txt");
        fs::write(&outside, "imported").unwrap();
        let src = outside.to_str().unwrap().to_string();
        assert_eq!(import_files(w, "notes", &[src.clone()]).unwrap().len(), 1);
        let again = import_files(w, "notes", &[src]).unwrap();
        assert!(again[0].ends_with(" (2).txt"), "{again:?}");
        assert!(import_files(w, "../", &[]).is_err());
        fs::remove_file(&outside).unwrap();
        let listed = entries(w, ".").unwrap();
        assert!(listed[0].is_dir && listed.iter().any(|e| e.path == "notes" && e.is_dir));
        assert_eq!(entries(w, "notes").unwrap().len(), 3);
        assert!(entries(w, "..").is_err());

        let listing = list_dir(w, ".").unwrap();
        assert!(listing.contains("notes/") && listing.contains("src/"));

        let found = search_files(w, "gamma", None, None).unwrap();
        assert!(found.contains("src/main.txt:3: GAMMA"), "{found}");
        let by_glob = search_files(w, "", None, Some("*.md")).unwrap();
        assert_eq!(by_glob, "notes/todo.md");
        assert_eq!(search_files(w, "zzz-not-here", None, None).unwrap(), "No matches found.");
        assert!(search_files(w, "B again(", None, None).is_ok());

        fs::remove_dir_all(ws).unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn runs_powershell_commands_on_windows() {
        let ws = temp_ws("exec-win");
        let w = ws.to_str().unwrap();
        let token = CancellationToken::new();

        let ok = exec(w, "Write-Output hello; Get-ChildItem src | ForEach-Object { $_.Name }", 60, &token)
            .await
            .unwrap();
        assert_eq!(ok.exit_code, Some(0), "{}", ok.output);
        assert!(ok.output.contains("hello") && ok.output.contains("main.txt"), "{}", ok.output);

        let cwd = exec(w, "(Get-Location).Path", 60, &token).await.unwrap();
        let name = ws.file_name().unwrap().to_string_lossy().into_owned();
        assert!(cwd.output.contains(&name), "{}", cwd.output);

        let fail = exec(w, "[Console]::Error.WriteLine('oops'); exit 3", 60, &token).await.unwrap();
        assert_eq!(fail.exit_code, Some(3), "{}", fail.output);
        assert!(fail.output.contains("oops"), "{}", fail.output);

        let started = std::time::Instant::now();
        let slow = exec(w, "Write-Output partial; Start-Sleep -Seconds 60", 3, &token).await.unwrap();
        assert!(slow.timed_out);
        assert!(slow.output.contains("timed out"), "{}", slow.output);
        assert!(started.elapsed() < Duration::from_secs(30));

        let t2 = CancellationToken::new();
        let t3 = t2.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            t3.cancel();
        });
        let cancelled = exec(w, "Start-Sleep -Seconds 60", 120, &t2).await.unwrap();
        assert!(cancelled.cancelled);

        let _ = fs::remove_dir_all(ws);
    }

    #[cfg(windows)]
    #[test]
    fn strips_verbatim_prefix_on_windows() {
        assert_eq!(plain_path(Path::new(r"\\?\C:\Users\me\proj")), PathBuf::from(r"C:\Users\me\proj"));
        assert_eq!(plain_path(Path::new(r"C:\Users\me")), PathBuf::from(r"C:\Users\me"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn runs_commands_with_timeout_and_cancel() {
        let ws = temp_ws("exec");
        let w = ws.to_str().unwrap();
        let token = CancellationToken::new();

        let ok = exec(w, "echo hello && ls src", 30, &token).await.unwrap();
        assert_eq!(ok.exit_code, Some(0));
        assert!(ok.output.contains("hello") && ok.output.contains("main.txt"));

        let fail = exec(w, "echo oops >&2; exit 3", 30, &token).await.unwrap();
        assert_eq!(fail.exit_code, Some(3));
        assert!(fail.output.contains("oops"));

        let slow = exec(w, "echo partial; sleep 20", 1, &token).await.unwrap();
        assert!(slow.timed_out);
        assert!(slow.output.contains("partial") && slow.output.contains("timed out"), "{}", slow.output);

        let started = std::time::Instant::now();
        let bg = exec(w, "sleep 30 & echo started", 30, &token).await.unwrap();
        assert!(bg.output.contains("started"));
        assert!(started.elapsed() < Duration::from_secs(10));

        let t2 = CancellationToken::new();
        let t3 = t2.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            t3.cancel();
        });
        let cancelled = exec(w, "sleep 20", 30, &t2).await.unwrap();
        assert!(cancelled.cancelled);

        fs::remove_dir_all(ws).unwrap();
    }
}
