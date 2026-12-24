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

/// SSHトンネル（LocalForward）の自動接続設定。秘密は含まない
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TunnelConfig {
    /// アプリ起動中に自動でトンネルを張るか（既定: 無効）
    #[serde(default)]
    pub enabled: bool,
    /// SSH接続先（ホスト名、またはssh configのHost名）
    #[serde(default)]
    pub host: String,
    /// ユーザー名（空欄なら接続先をssh configのHost名として扱う）
    #[serde(default)]
    pub user: String,
    /// 秘密鍵ファイル（任意）
    #[serde(default)]
    pub identity_file: String,
    /// ローカルポート（既定: 443）
    #[serde(default = "default_local_port")]
    pub local_port: u16,
    /// 転送先ホスト（SSHサーバーから見た宛先。既定: 127.0.0.1）
    #[serde(default = "default_remote_host")]
    pub remote_host: String,
    /// 転送先ポート（既定: 8443）
    #[serde(default = "default_remote_port")]
    pub remote_port: u16,
}

fn default_local_port() -> u16 {
    443
}
fn default_remote_host() -> String {
    "127.0.0.1".to_string()
}
fn default_remote_port() -> u16 {
    8443
}

impl Default for TunnelConfig {
    fn default() -> Self {
        TunnelConfig {
            enabled: false,
            host: String::new(),
            user: String::new(),
            identity_file: String::new(),
            local_port: default_local_port(),
            remote_host: default_remote_host(),
            remote_port: default_remote_port(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    /// 旧形式（v0.2.x）: リポジトリの場所。env_file_paths への移行のためだけに残す
    #[serde(default)]
    pub repo_path: String,
    /// 旧形式（v0.2.x）: 単一envファイル（リポジトリ相対パス）
    #[serde(default)]
    pub env_file: String,
    /// 旧形式（v0.2.x）: envファイル一覧（リポジトリ相対パス）
    #[serde(default)]
    pub env_files: Vec<String>,
    /// 登録済みの暗号化envファイル（絶対パス。WSL UNCパス含む）。複数登録できる
    #[serde(default)]
    pub env_file_paths: Vec<String>,
    pub age_key_path: String,
    pub ssh_dir: String,
    pub servers: Vec<ServerConfig>,
    /// vault（Vaultwarden / Bitwarden互換サーバー）のURL。秘密ではないので平文で保存する
    #[serde(default)]
    pub vault_url: String,
    /// SSHトンネル自動接続の設定
    #[serde(default)]
    pub tunnel: TunnelConfig,
}

impl Default for Settings {
    fn default() -> Self {
        let home = home_dir();
        Settings {
            repo_path: String::new(),
            env_file: String::new(),
            env_files: Vec::new(),
            env_file_paths: Vec::new(),
            age_key_path: home
                .join(".config")
                .join("sops")
                .join("age")
                .join("keys.txt")
                .to_string_lossy()
                .to_string(),
            ssh_dir: home.join(".ssh").to_string_lossy().to_string(),
            servers: Vec::new(),
            vault_url: String::new(),
            tunnel: TunnelConfig::default(),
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

/// パスが絶対パス（Windowsドライブ・UNC・POSIX）かどうか
fn is_absolute_path(p: &str) -> bool {
    let p = p.trim();
    p.starts_with('/')
        || p.starts_with("\\\\")
        || (p.len() >= 3
            && p.as_bytes()[1] == b':'
            && (p.as_bytes()[2] == b'\\' || p.as_bytes()[2] == b'/'))
}

/// env_file_paths の正規化と、旧形式（repo_path＋相対パス）からの移行
fn normalize(s: &mut Settings) {
    let mut paths: Vec<String> = Vec::new();
    let push = |p: &str, paths: &mut Vec<String>| {
        let p = p.trim().to_string();
        if !p.is_empty() && !paths.contains(&p) {
            paths.push(p);
        }
    };
    for p in &s.env_file_paths {
        push(p, &mut paths);
    }
    // 旧形式の移行: env_files（相対パス）を repo_path と結合して絶対パス化する
    let legacy: Vec<String> = if s.env_files.is_empty() && !s.env_file.trim().is_empty() {
        vec![s.env_file.clone()]
    } else {
        s.env_files.clone()
    };
    for f in &legacy {
        let f = f.trim();
        if f.is_empty() {
            continue;
        }
        if is_absolute_path(f) {
            push(f, &mut paths);
        } else if !s.repo_path.trim().is_empty() {
            // Windows/UNCパスは区切りをバックスラッシュに揃えて文字列で結合する
            let repo = s.repo_path.trim().trim_end_matches(['\\', '/']);
            let joined = if repo.contains('\\') {
                format!("{}\\{}", repo, f.replace('/', "\\"))
            } else {
                format!("{}/{}", repo, f.replace('\\', "/"))
            };
            push(&joined, &mut paths);
        }
    }
    s.env_file_paths = paths;
}

#[tauri::command]
pub fn get_settings(app: tauri::AppHandle) -> Result<Settings, String> {
    load(&app)
}

/// 古い設定オブジェクトによる上書きから、保存済みの値を守る。
/// 画面側の状態が古いまま保存されても、vaultのURLやトンネル設定などが
/// 空欄・既定値で消えないようにする（意図的な全削除は設定ファイル直接編集で）。
fn merge_preserve(existing: &Settings, incoming: &mut Settings) {
    if incoming.vault_url.trim().is_empty() && !existing.vault_url.trim().is_empty() {
        incoming.vault_url = existing.vault_url.clone();
    }
    if incoming.tunnel == TunnelConfig::default() && existing.tunnel != TunnelConfig::default() {
        incoming.tunnel = existing.tunnel.clone();
    }
    if incoming.age_key_path.trim().is_empty() && !existing.age_key_path.trim().is_empty() {
        incoming.age_key_path = existing.age_key_path.clone();
    }
    if incoming.ssh_dir.trim().is_empty() && !existing.ssh_dir.trim().is_empty() {
        incoming.ssh_dir = existing.ssh_dir.clone();
    }
}

#[tauri::command]
pub fn save_settings(app: tauri::AppHandle, mut settings: Settings) -> Result<Settings, String> {
    // 保存済みの値を読み、古い画面状態による空欄上書きを防ぐ
    if let Ok(existing) = load(&app) {
        merge_preserve(&existing, &mut settings);
    }
    normalize(&mut settings);
    let path = settings_path(&app)?;
    let text = serde_json::to_string_pretty(&settings)
        .map_err(|e| format!("設定を変換できません: {e}"))?;
    // 一時ファイルへ書いてから置き換え、書き込み途中の破損を防ぐ
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, &text).map_err(|e| format!("設定を保存できません: {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("設定を保存できません: {e}"))?;
    // 読み戻して、保存内容がそのまま読めることを確認する
    let saved = load(&app)?;
    // トンネル設定の変更（有効化・接続先変更・無効化）を即座に反映する
    crate::tunnel::reconcile_async(&app);
    Ok(saved)
}

const KEYRING_SERVICE: &str = "kagiya";
const KEYRING_USER: &str = "github-pat";

pub fn keyring_get(user: &str) -> Result<String, String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, user)
        .map_err(|e| format!("資格情報ストアを開けません: {e}"))?;
    entry
        .get_password()
        .map_err(|_| "未保存です".to_string())
}

pub fn keyring_set(user: &str, value: &str) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, user)
        .map_err(|e| format!("資格情報ストアを開けません: {e}"))?;
    entry
        .set_password(value)
        .map_err(|e| format!("資格情報を保存できません: {e}"))
}

pub fn github_token() -> Result<String, String> {
    keyring_get(KEYRING_USER)
        .map_err(|_| "GitHubトークンが未保存です。設定タブで保存してください".to_string())
}

#[tauri::command]
pub fn set_github_token(token: String) -> Result<(), String> {
    keyring_set(KEYRING_USER, &token)
}

#[tauri::command]
pub fn has_github_token() -> bool {
    github_token().is_ok()
}

#[derive(Debug, Clone, Serialize)]
pub struct DetectedSetup {
    pub age_key_path: Option<String>,
    pub ssh_dir: Option<String>,
    /// 見つけた暗号化envファイル（絶対パス）
    pub env_file_paths: Vec<String>,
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

/// ホーム配下を浅く走査し、.sops.yaml と *.sops.env を持つ場所からenvファイル候補を集める
fn find_env_file_candidates(home_unc: &str) -> Vec<String> {
    let skip = ["node_modules", "target", "dist"];
    let mut queue: Vec<(PathBuf, usize)> = vec![(PathBuf::from(home_unc), 0)];
    let mut visited = 0usize;
    let mut candidates: Vec<String> = Vec::new();
    while let Some((dir, depth)) = queue.pop() {
        visited += 1;
        if visited > 2000 {
            break;
        }
        if depth > 0 && dir.join(".sops.yaml").exists() {
            for rel in crate::env::scan_env_files(&dir.to_string_lossy()) {
                let abs = dir.join(rel.replace('/', "\\"));
                let abs = abs.to_string_lossy().to_string();
                if !candidates.contains(&abs) {
                    candidates.push(abs);
                }
            }
            if !candidates.is_empty() {
                return candidates;
            }
        }
        if depth >= 3 {
            continue;
        }
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('.') || skip.contains(&name.as_str()) {
                    continue;
                }
                let path = entry.path();
                if path.is_dir() {
                    queue.push((path, depth + 1));
                }
            }
        }
    }
    candidates
}

/// WSL の中から age 鍵・envファイル・SSH 設定を探して、初回設定の候補を返す
#[tauri::command]
pub fn detect_setup() -> DetectedSetup {
    let mut found = DetectedSetup {
        age_key_path: None,
        ssh_dir: None,
        env_file_paths: Vec::new(),
        servers: Vec::new(),
        notes: Vec::new(),
    };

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

        if found.env_file_paths.is_empty() {
            let home_unc = wsl::unc_for(&distro, &home);
            let candidates = find_env_file_candidates(&home_unc);
            if !candidates.is_empty() {
                found.notes.push(format!(
                    "WSL（{distro}）で暗号化envファイルを{}件見つけました",
                    candidates.len()
                ));
                found.env_file_paths = candidates;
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

        if !found.env_file_paths.is_empty() && found.age_key_path.is_some() {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_legacy_repo_relative_env_files() {
        let mut s = Settings {
            repo_path: r"\\wsl.localhost\Ubuntu\home\you\projects\my-app".to_string(),
            env_file: "secrets/app.sops.env".to_string(),
            env_files: vec!["secrets/app.sops.env".to_string(), "web.sops.env".to_string()],
            ..Settings::default()
        };
        normalize(&mut s);
        assert_eq!(
            s.env_file_paths,
            vec![
                r"\\wsl.localhost\Ubuntu\home\you\projects\my-app\secrets\app.sops.env"
                    .to_string(),
                r"\\wsl.localhost\Ubuntu\home\you\projects\my-app\web.sops.env".to_string(),
            ]
        );
        // 二度目の正規化でも増えない
        normalize(&mut s);
        assert_eq!(s.env_file_paths.len(), 2);
    }

    #[test]
    fn old_settings_without_tunnel_get_defaults() {
        // v0.3.0以前の設定ファイル（tunnel項目なし）を読んでも壊れない
        let text = r#"{
            "env_file_paths": [],
            "age_key_path": "keys.txt",
            "ssh_dir": ".ssh",
            "servers": [],
            "vault_url": "https://vault.example.com"
        }"#;
        let s: Settings = serde_json::from_str(text).unwrap();
        assert!(!s.tunnel.enabled);
        assert_eq!(s.tunnel.local_port, 443);
        assert_eq!(s.tunnel.remote_host, "127.0.0.1");
        assert_eq!(s.tunnel.remote_port, 8443);
    }

    #[test]
    fn keeps_absolute_paths_and_dedups() {
        let mut s = Settings {
            env_file_paths: vec![
                r"C:\Users\you\projects\my-app\secrets\app.sops.env".to_string(),
                r"C:\Users\you\projects\my-app\secrets\app.sops.env".to_string(),
            ],
            ..Settings::default()
        };
        normalize(&mut s);
        assert_eq!(s.env_file_paths.len(), 1);
    }

    #[test]
    fn stale_save_preserves_vault_url_and_tunnel() {
        // 保存済み: URLとトンネル設定あり
        let existing = Settings {
            vault_url: "https://vault.example.com".to_string(),
            tunnel: TunnelConfig {
                enabled: true,
                host: "server.example.com".to_string(),
                ..TunnelConfig::default()
            },
            ..Settings::default()
        };
        // 古い画面状態からの保存: URL空欄・トンネル既定値
        let mut incoming = Settings::default();
        merge_preserve(&existing, &mut incoming);
        assert_eq!(incoming.vault_url, "https://vault.example.com");
        assert!(incoming.tunnel.enabled);
        assert_eq!(incoming.tunnel.host, "server.example.com");
    }

    #[test]
    fn settings_roundtrip_keeps_vault_url() {
        // URL入力→保存→再起動（読み込み）の両経路でURLが保持されること
        let s = Settings {
            vault_url: "https://vault.example.com".to_string(),
            ..Settings::default()
        };
        let text = serde_json::to_string(&s).unwrap();
        let loaded: Settings = serde_json::from_str(&text).unwrap();
        assert_eq!(loaded.vault_url, "https://vault.example.com");
        // 新しいURLで上書き保存した場合は新しい値になる
        let mut incoming = Settings {
            vault_url: "https://other.example.com".to_string(),
            ..Settings::default()
        };
        merge_preserve(&loaded, &mut incoming);
        assert_eq!(incoming.vault_url, "https://other.example.com");
    }
}
