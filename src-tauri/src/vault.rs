use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

use aes_gcm::{
    aead::{rand_core::RngCore, Aead, KeyInit, OsRng},
    Aes256Gcm, Nonce,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

const MAGIC: &[u8; 4] = b"LAI1";
const NONCE_LEN: usize = 12;
const SERVICE: &str = "dev.localai.workspace";
const ACCOUNT: &str = "storage-key";
const MIN_PASSWORD: usize = 8;

pub type Key = [u8; 32];

#[derive(Default)]
pub struct Vault {
    key: Mutex<Option<Key>>,
}

impl Vault {
    pub fn key(&self) -> Result<Key, String> {
        self.key
            .lock()
            .unwrap()
            .ok_or_else(|| "Local AI is locked.".to_string())
    }

    fn set(&self, key: Option<Key>) {
        *self.key.lock().unwrap() = key;
    }
}

#[derive(Serialize, Deserialize, Clone)]
struct Meta {
    mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    salt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wrapped: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    locked: bool,
    mode: String,
    error: Option<String>,
}

fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    OsRng.fill_bytes(&mut bytes);
    bytes
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn from_hex(text: &str) -> Option<Vec<u8>> {
    let text = text.trim();
    if text.len() % 2 != 0 || !text.is_ascii() {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok())
        .collect()
}

fn key_from_hex(text: &str) -> Option<Key> {
    from_hex(text)?.try_into().ok()
}

pub fn is_sealed(data: &[u8]) -> bool {
    data.len() >= MAGIC.len() + NONCE_LEN && data.starts_with(MAGIC)
}

pub fn seal(key: &Key, plain: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new(key.into());
    let nonce: [u8; NONCE_LEN] = random();
    let sealed = cipher
        .encrypt(Nonce::from_slice(&nonce), plain)
        .map_err(|_| "Could not encrypt the data.".to_string())?;
    let mut out = Vec::with_capacity(MAGIC.len() + NONCE_LEN + sealed.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&sealed);
    Ok(out)
}

pub fn open(key: &Key, data: &[u8]) -> Result<Vec<u8>, String> {
    if !is_sealed(data) {
        return Err("The data is not encrypted.".into());
    }
    let (nonce, sealed) = data[MAGIC.len()..].split_at(NONCE_LEN);
    Aes256Gcm::new(key.into())
        .decrypt(Nonce::from_slice(nonce), sealed)
        .map_err(|_| "The saved data could not be decrypted.".to_string())
}

fn derive(password: &str, salt: &[u8]) -> Result<Key, String> {
    let mut out = [0u8; 32];
    argon2::Argon2::default()
        .hash_password_into(password.as_bytes(), salt, &mut out)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

fn wrap(password: &str, key: &Key) -> Result<Meta, String> {
    let salt: [u8; 16] = random();
    let wrapped = seal(&derive(password, &salt)?, key)?;
    Ok(Meta {
        mode: "password".into(),
        salt: Some(to_hex(&salt)),
        wrapped: Some(to_hex(&wrapped)),
    })
}

fn unwrap(password: &str, meta: &Meta) -> Result<Key, String> {
    let damaged = || "The password file is damaged.".to_string();
    let salt = meta.salt.as_deref().and_then(from_hex).ok_or_else(damaged)?;
    let wrapped = meta.wrapped.as_deref().and_then(from_hex).ok_or_else(damaged)?;
    open(&derive(password, &salt)?, &wrapped)
        .ok()
        .and_then(|k| k.try_into().ok())
        .ok_or_else(|| "Wrong password.".to_string())
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

fn meta_path(dir: &Path) -> PathBuf {
    dir.join("vault.json")
}

fn key_path(dir: &Path) -> PathBuf {
    dir.join("storage.key")
}

fn load_meta(dir: &Path) -> Option<Meta> {
    serde_json::from_str(&fs::read_to_string(meta_path(dir)).ok()?).ok()
}

fn save_meta(dir: &Path, meta: &Meta) -> Result<(), String> {
    let text = serde_json::to_string(meta).map_err(|e| e.to_string())?;
    write_private(&meta_path(dir), text.as_bytes())
}

fn keychain<T, F>(action: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&keyring::Entry) -> keyring::Result<T> + Send + 'static,
{
    let off = cfg!(test)
        || (cfg!(debug_assertions) && std::env::var("LOCALAI_VAULT").as_deref() == Ok("file"));
    if off {
        return Err("The system keychain is turned off for this run.".into());
    }
    std::thread::spawn(move || {
        let entry = keyring::Entry::new(SERVICE, ACCOUNT).map_err(|e| e.to_string())?;
        action(&entry).map_err(|e| e.to_string())
    })
    .join()
    .map_err(|_| "The system keychain is not available.".to_string())?
}

fn store_key(dir: &Path, key: &Key) -> Result<String, String> {
    let hex = to_hex(key);
    let saved = hex.clone();
    let stored = keychain(move |entry| entry.set_password(&saved)).is_ok()
        && keychain(|entry| entry.get_password()).is_ok_and(|back| back == hex);
    if stored {
        let _ = fs::remove_file(key_path(dir));
        return Ok("keychain".into());
    }
    write_private(&key_path(dir), hex.as_bytes())?;
    Ok("file".into())
}

fn forget_key(dir: &Path) {
    let _ = keychain(|entry| entry.delete_credential());
    let _ = fs::remove_file(key_path(dir));
}

fn migrate(dir: &Path, key: &Key) {
    let Ok(items) = fs::read_dir(dir.join("store")) else {
        return;
    };
    for item in items.flatten() {
        let path = item.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else { continue };
        if is_sealed(&bytes) {
            continue;
        }
        if let Ok(sealed) = seal(key, &bytes) {
            let _ = write_private(&path, &sealed);
        }
    }
}

fn locked(mode: &str, error: Option<String>) -> Status {
    Status {
        locked: true,
        mode: mode.into(),
        error,
    }
}

fn unlocked(vault: &Vault, dir: &Path, mode: &str, key: Key) -> Status {
    migrate(dir, &key);
    vault.set(Some(key));
    Status {
        locked: false,
        mode: mode.into(),
        error: None,
    }
}

fn status(dir: &Path, vault: &Vault) -> Result<Status, String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let Some(meta) = load_meta(dir) else {
        let key: Key = random();
        let mode = store_key(dir, &key)?;
        save_meta(
            dir,
            &Meta {
                mode: mode.clone(),
                salt: None,
                wrapped: None,
            },
        )?;
        return Ok(unlocked(vault, dir, &mode, key));
    };
    if vault.key().is_ok() {
        return Ok(Status {
            locked: false,
            mode: meta.mode,
            error: None,
        });
    }
    match meta.mode.as_str() {
        "password" => Ok(locked("password", None)),
        "keychain" => match keychain(|entry| entry.get_password()) {
            Ok(hex) => match key_from_hex(&hex) {
                Some(key) => Ok(unlocked(vault, dir, "keychain", key)),
                None => Ok(locked(
                    "keychain",
                    Some("The key in the system keychain is damaged.".into()),
                )),
            },
            Err(e) => Ok(locked("keychain", Some(e))),
        },
        _ => match fs::read_to_string(key_path(dir))
            .ok()
            .and_then(|hex| key_from_hex(&hex))
        {
            Some(key) => Ok(unlocked(vault, dir, "file", key)),
            None => Ok(locked(
                "file",
                Some("The key file is missing or damaged.".into()),
            )),
        },
    }
}

fn unlock(dir: &Path, vault: &Vault, password: &str) -> Result<Status, String> {
    let meta = load_meta(dir).ok_or("No password is set.")?;
    if meta.mode != "password" {
        return status(dir, vault);
    }
    let key = unwrap(password, &meta)?;
    Ok(unlocked(vault, dir, "password", key))
}

fn set_password(
    dir: &Path,
    vault: &Vault,
    current: Option<&str>,
    new: Option<&str>,
) -> Result<Status, String> {
    let key = vault.key()?;
    let meta = load_meta(dir).ok_or("Storage is not set up yet.")?;
    if meta.mode == "password" {
        let matches = unwrap(current.unwrap_or(""), &meta).is_ok_and(|k| k == key);
        if !matches {
            return Err("The current password is wrong.".into());
        }
    }
    let mode = match new {
        Some(password) => {
            if password.chars().count() < MIN_PASSWORD {
                return Err(format!(
                    "Use a password of at least {MIN_PASSWORD} characters."
                ));
            }
            save_meta(dir, &wrap(password, &key)?)?;
            forget_key(dir);
            "password".to_string()
        }
        None => {
            let mode = store_key(dir, &key)?;
            save_meta(
                dir,
                &Meta {
                    mode: mode.clone(),
                    salt: None,
                    wrapped: None,
                },
            )?;
            mode
        }
    };
    Ok(Status {
        locked: false,
        mode,
        error: None,
    })
}

fn lock(dir: &Path, vault: &Vault) -> Result<(), String> {
    match load_meta(dir) {
        Some(meta) if meta.mode == "password" => {
            vault.set(None);
            Ok(())
        }
        _ => Err("Set a password first.".into()),
    }
}

fn reset(dir: &Path, vault: &Vault) -> Result<(), String> {
    vault.set(None);
    if let Ok(items) = fs::read_dir(dir.join("store")) {
        for item in items.flatten() {
            let _ = fs::remove_file(item.path());
        }
    }
    forget_key(dir);
    match fs::remove_file(meta_path(dir)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command(async)]
pub fn vault_status(app: AppHandle, vault: State<'_, Vault>) -> Result<Status, String> {
    status(&crate::data_dir(&app)?, &vault)
}

#[tauri::command(async)]
pub fn vault_unlock(
    app: AppHandle,
    vault: State<'_, Vault>,
    password: String,
) -> Result<Status, String> {
    unlock(&crate::data_dir(&app)?, &vault, &password)
}

#[tauri::command(async)]
pub fn vault_set_password(
    app: AppHandle,
    vault: State<'_, Vault>,
    current: Option<String>,
    new: Option<String>,
) -> Result<Status, String> {
    set_password(
        &crate::data_dir(&app)?,
        &vault,
        current.as_deref(),
        new.as_deref(),
    )
}

#[tauri::command(async)]
pub fn vault_lock(app: AppHandle, vault: State<'_, Vault>) -> Result<(), String> {
    lock(&crate::data_dir(&app)?, &vault)
}

#[tauri::command(async)]
pub fn vault_reset(app: AppHandle, vault: State<'_, Vault>) -> Result<(), String> {
    reset(&crate::data_dir(&app)?, &vault)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("localai-vault-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("store")).unwrap();
        dir
    }

    fn file_mode(dir: &Path, vault: &Vault) -> Key {
        let key: Key = random();
        write_private(&key_path(dir), to_hex(&key).as_bytes()).unwrap();
        save_meta(dir, &Meta { mode: "file".into(), salt: None, wrapped: None }).unwrap();
        assert!(!status(dir, vault).unwrap().locked);
        key
    }

    #[test]
    fn seals_and_opens() {
        let key: Key = random();
        let sealed = seal(&key, "héllo 🌊".as_bytes()).unwrap();
        assert!(is_sealed(&sealed) && !is_sealed(b"{\"plain\":true}"));
        assert!(!sealed.windows(3).any(|w| w == b"llo"));
        assert_eq!(open(&key, &sealed).unwrap(), "héllo 🌊".as_bytes());
        assert_ne!(seal(&key, b"same").unwrap(), seal(&key, b"same").unwrap());

        let mut tampered = sealed.clone();
        *tampered.last_mut().unwrap() ^= 1;
        assert!(open(&key, &tampered).is_err());
        assert!(open(&random(), &sealed).is_err());
        assert!(open(&key, b"plain text").is_err());
    }

    #[test]
    fn hex_round_trips() {
        let key: Key = random();
        assert_eq!(key_from_hex(&to_hex(&key)), Some(key));
        assert!(key_from_hex("zz").is_none() && key_from_hex("abc").is_none() && key_from_hex("ab").is_none());
    }

    #[test]
    fn password_wraps_the_key() {
        let key: Key = random();
        let meta = wrap("correct horse", &key).unwrap();
        assert_eq!(unwrap("correct horse", &meta).unwrap(), key);
        assert_eq!(unwrap("wrong horse", &meta).unwrap_err(), "Wrong password.");
        assert!(!meta.wrapped.unwrap().contains(&to_hex(&key)));
    }

    #[test]
    fn encrypts_existing_files_and_locks_with_a_password() {
        let dir = temp_dir("flow");
        let vault = Vault::default();
        fs::write(dir.join("store/settings.json"), "{\"apiKey\":\"sk-secret\"}").unwrap();
        let key = file_mode(&dir, &vault);

        let on_disk = fs::read(dir.join("store/settings.json")).unwrap();
        assert!(is_sealed(&on_disk));
        assert!(!String::from_utf8_lossy(&on_disk).contains("sk-secret"));
        assert_eq!(open(&key, &on_disk).unwrap(), b"{\"apiKey\":\"sk-secret\"}");

        assert!(lock(&dir, &vault).is_err());
        assert!(set_password(&dir, &vault, None, Some("short")).is_err());
        let set = set_password(&dir, &vault, None, Some("long enough pw")).unwrap();
        assert_eq!(set.mode, "password");
        assert!(!key_path(&dir).exists());

        lock(&dir, &vault).unwrap();
        assert!(vault.key().is_err());
        assert!(status(&dir, &vault).unwrap().locked);
        assert!(unlock(&dir, &vault, "not the password").is_err());
        assert!(vault.key().is_err());
        assert!(!unlock(&dir, &vault, "long enough pw").unwrap().locked);
        assert_eq!(vault.key().unwrap(), key);

        assert!(set_password(&dir, &vault, Some("nope"), Some("another password")).is_err());
        set_password(&dir, &vault, Some("long enough pw"), Some("another password")).unwrap();
        lock(&dir, &vault).unwrap();
        assert!(unlock(&dir, &vault, "long enough pw").is_err());
        unlock(&dir, &vault, "another password").unwrap();

        assert!(set_password(&dir, &vault, None, None).is_err());
        let removed = set_password(&dir, &vault, Some("another password"), None).unwrap();
        assert_eq!(removed.mode, "file");
        vault.set(None);
        assert!(!status(&dir, &vault).unwrap().locked);
        assert_eq!(vault.key().unwrap(), key);

        reset(&dir, &vault).unwrap();
        assert!(vault.key().is_err());
        assert!(!meta_path(&dir).exists() && !dir.join("store/settings.json").exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
