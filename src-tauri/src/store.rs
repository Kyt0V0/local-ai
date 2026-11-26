use std::{fs, path::PathBuf};

use tauri::{AppHandle, State};

use crate::vault::{self, Vault};

fn store_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = crate::data_dir(app)?.join("store");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    private_dir(&dir);
    Ok(dir)
}

fn private_dir(dir: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
}

pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 120
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

fn entry(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    if !valid_name(name) {
        return Err(format!("Invalid store key: {name}"));
    }
    Ok(store_dir(app)?.join(format!("{name}.json")))
}

#[tauri::command(async)]
pub fn store_read(
    app: AppHandle,
    vault: State<'_, Vault>,
    name: String,
) -> Result<Option<String>, String> {
    let path = entry(&app, &name)?;
    match fs::read(&path) {
        Ok(bytes) => {
            let plain = if vault::is_sealed(&bytes) {
                vault::open(&vault.key()?, &bytes)?
            } else {
                bytes
            };
            Ok(Some(String::from_utf8_lossy(&plain).into_owned()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command(async)]
pub fn store_write(
    app: AppHandle,
    vault: State<'_, Vault>,
    name: String,
    content: String,
) -> Result<(), String> {
    let path = entry(&app, &name)?;
    let sealed = vault::seal(&vault.key()?, content.as_bytes())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, sealed).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn store_set_aside(app: AppHandle, name: String) -> Result<(), String> {
    let path = entry(&app, &name)?;
    match fs::rename(&path, path.with_extension("damaged")) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command(async)]
pub fn store_delete(app: AppHandle, name: String) -> Result<(), String> {
    let path = entry(&app, &name)?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command(async)]
pub fn store_list(app: AppHandle) -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    for item in fs::read_dir(store_dir(&app)?).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        let file = item.file_name().to_string_lossy().into_owned();
        if let Some(name) = file.strip_suffix(".json") {
            if valid_name(name) {
                names.push(name.to_string());
            }
        }
    }
    Ok(names)
}

#[tauri::command(async)]
pub fn save_text_file(path: String, content: String) -> Result<(), String> {
    fs::write(path, content).map_err(|e| e.to_string())
}

fn workspace_dir(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if !valid_name(id) {
        return Err(format!("Invalid chat id: {id}"));
    }
    let root = crate::data_dir(app)?.join("workspaces");
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    private_dir(&root);
    Ok(root.join(id))
}

#[tauri::command(async)]
pub fn workspace_for(app: AppHandle, id: String) -> Result<String, String> {
    let dir = workspace_dir(&app, &id)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command(async)]
pub fn workspace_discard(app: AppHandle, id: String) -> Result<bool, String> {
    let dir = workspace_dir(&app, &id)?;
    if !dir.exists() {
        return Ok(true);
    }
    Ok(fs::remove_dir(&dir).is_ok())
}

#[cfg(test)]
mod tests {
    use super::valid_name;

    #[test]
    fn rejects_path_tricks() {
        assert!(valid_name("settings"));
        assert!(valid_name("conv-abc_123"));
        assert!(!valid_name("../secrets"));
        assert!(!valid_name("a/b"));
        assert!(!valid_name(".hidden"));
        assert!(!valid_name(""));
    }
}
