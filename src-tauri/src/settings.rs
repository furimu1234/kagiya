use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::Manager;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerConfig {
    pub name: String,
    pub host: String,
    pub user: String,
    pub port: u16,
    pub identity_file: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    pub repo_path: String,
    pub env_file: String,
    pub age_key_path: String,
    pub ssh_dir: String,
    pub servers: Vec<ServerConfig>,
}

impl Default for Settings {
    fn default() -> Self {
        let home = home_dir();
        Settings {
            repo_path: String::new(),
            env_file: "secrets/app.sops.env".to_string(),
            age_key_path: home
                .join(".config")
                .join("sops")
                .join("age")
                .join("keys.txt")
                .to_string_lossy()
                .to_string(),
            ssh_dir: home.join(".ssh").to_string_lossy().to_string(),
            servers: Vec::new(),
        }
    }
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_default()
}

fn settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("設定フォルダを取得できません: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("設定フォルダを作成できません: {e}"))?;
    Ok(dir.join("settings.json"))
}

pub fn load(app: &tauri::AppHandle) -> Result<Settings, String> {
    let path = settings_path(app)?;
    if !path.exists() {
        return Ok(Settings::default());
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("設定を読めません: {e}"))?;
    serde_json::from_str(&text).map_err(|e| format!("設定の形式が不正です: {e}"))
}

#[tauri::command]
pub fn get_settings(app: tauri::AppHandle) -> Result<Settings, String> {
    load(&app)
}

#[tauri::command]
pub fn save_settings(app: tauri::AppHandle, settings: Settings) -> Result<(), String> {
    let path = settings_path(&app)?;
    let text = serde_json::to_string_pretty(&settings)
        .map_err(|e| format!("設定を変換できません: {e}"))?;
    fs::write(&path, text).map_err(|e| format!("設定を保存できません: {e}"))
}

const KEYRING_SERVICE: &str = "kagiya";
const KEYRING_USER: &str = "github-pat";

pub fn github_token() -> Result<String, String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|e| format!("資格情報ストアを開けません: {e}"))?;
    entry
        .get_password()
        .map_err(|_| "GitHubトークンが未保存です。設定タブで保存してください".to_string())
}

#[tauri::command]
pub fn set_github_token(token: String) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|e| format!("資格情報ストアを開けません: {e}"))?;
    entry
        .set_password(&token)
        .map_err(|e| format!("トークンを保存できません: {e}"))
}

#[tauri::command]
pub fn has_github_token() -> bool {
    github_token().is_ok()
}
