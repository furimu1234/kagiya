use crate::wsl;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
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
    /// 旧形式（単一ファイル）。env_files への移行と旧版互換のため残す
    #[serde(default)]
    pub env_file: String,
    /// 登録済みの暗号化envファイル（リポジトリからの相対パス）。複数登録できる
    #[serde(default)]
    pub env_files: Vec<String>,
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
            env_files: vec!["secrets/app.sops.env".to_string()],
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
    let mut s: Settings =
        serde_json::from_str(&text).map_err(|e| format!("設定の形式が不正です: {e}"))?;
    normalize(&mut s);
    Ok(s)
}

/// env_files の正規化: 空白除去・重複除去。旧形式の env_file しか無ければ取り込む
fn normalize(s: &mut Settings) {
    let mut files: Vec<String> = Vec::new();
    for f in &s.env_files {
        let f = f.trim().replace('\\', "/");
        if !f.is_empty() && !files.contains(&f) {
            files.push(f);
        }
    }
    if files.is_empty() && !s.env_file.trim().is_empty() {
        files.push(s.env_file.trim().replace('\\', "/"));
    }
    s.env_files = files;
    if let Some(first) = s.env_files.first() {
        s.env_file = first.clone();
    }
}

#[tauri::command]
pub fn get_settings(app: tauri::AppHandle) -> Result<Settings, String> {
    load(&app)
}

#[tauri::command]
pub fn save_settings(app: tauri::AppHandle, mut settings: Settings) -> Result<(), String> {
    normalize(&mut settings);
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

#[derive(Debug, Clone, Serialize)]
pub struct DetectedSetup {
    pub repo_path: Option<String>,
    pub age_key_path: Option<String>,
    pub ssh_dir: Option<String>,
    pub env_files: Vec<String>,
    pub servers: Vec<ServerConfig>,
    pub notes: Vec<String>,
}

fn parse_ssh_config_aliases(text: &str) -> Vec<String> {
    let mut aliases = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        if let Some(key) = parts.next() {
            if key.eq_ignore_ascii_case("host") {
                for alias in parts {
                    if !alias.contains('*') && !alias.contains('?') && !alias.contains('!') {
                        aliases.push(alias.to_string());
                    }
                }
            }
        }
    }
    aliases.sort();
    aliases.dedup();
    aliases
}

/// WSL の中から age 鍵・リポジトリ・SSH 設定を探して、初回設定の候補を返す
#[tauri::command]
pub fn detect_setup() -> DetectedSetup {
    let mut found = DetectedSetup {
        repo_path: None,
        age_key_path: None,
        ssh_dir: None,
        env_files: Vec::new(),
        servers: Vec::new(),
        notes: Vec::new(),
    };

    let repo_candidates = [
        "your-repo",
        "projects/your-repo",
        "projects/your-repo",
        "projects/your-repo",
        "dev/your-repo",
        "src/your-repo",
    ];

    for distro in wsl::list_distros() {
        let Some(home) = wsl::wsl_home(&distro) else {
            continue;
        };

        if found.age_key_path.is_none() {
            let age_unc = wsl::unc_for(&distro, &format!("{home}/.config/sops/age/keys.txt"));
            if Path::new(&age_unc).exists() {
                found
                    .notes
                    .push(format!("WSL（{distro}）のage鍵を見つけました"));
                found.age_key_path = Some(age_unc);
            }
        }

        if found.repo_path.is_none() {
            for cand in repo_candidates {
                let repo_unc = wsl::unc_for(&distro, &format!("{home}/{cand}"));
                let env_ok = Path::new(&repo_unc)
                    .join("secrets")
                    .join("app.sops.env")
                    .exists();
                let sops_ok = Path::new(&repo_unc).join(".sops.yaml").exists();
                if env_ok && sops_ok {
                    found.notes.push(format!(
                        "WSL（{distro}）のリポジトリを見つけました: ~/{cand}"
                    ));
                    found.env_files = crate::env::scan_env_files(&repo_unc);
                    if !found.env_files.is_empty() {
                        found.notes.push(format!(
                            "暗号化envファイルを{}件見つけました",
                            found.env_files.len()
                        ));
                    }
                    found.repo_path = Some(repo_unc);
                    break;
                }
            }
        }

        if found.ssh_dir.is_none() {
            let ssh_unc = wsl::unc_for(&distro, &format!("{home}/.ssh"));
            if Path::new(&ssh_unc).exists() {
                found
                    .notes
                    .push(format!("WSL（{distro}）のSSHフォルダを見つけました"));
                found.ssh_dir = Some(ssh_unc.clone());
                if let Ok(config) = fs::read_to_string(Path::new(&ssh_unc).join("config")) {
                    for alias in parse_ssh_config_aliases(&config) {
                        found.servers.push(ServerConfig {
                            name: alias.clone(),
                            host: alias,
                            user: String::new(),
                            port: 22,
                            identity_file: String::new(),
                        });
                    }
                    if !found.servers.is_empty() {
                        found
                            .notes
                            .push("ssh config の名前をサーバーとして取り込みました".to_string());
                    }
                }
            }
        }

        if found.repo_path.is_some() && found.age_key_path.is_some() {
            break;
        }
    }

    if found.age_key_path.is_none() {
        let default_age = Settings::default().age_key_path;
        if Path::new(&default_age).exists() {
            found.age_key_path = Some(default_age);
        }
    }

    if found.notes.is_empty() {
        found
            .notes
            .push("自動検出では見つかりませんでした。手動で指定してください".to_string());
    }
    found
}
