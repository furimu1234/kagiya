use crate::settings::{self, ServerConfig, Settings};
use crate::wsl;
use serde::Serialize;
use ssh_key::{Algorithm, HashAlg, LineEnding, PrivateKey, PublicKey};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Debug, Clone, Serialize)]
pub struct SshKeyInfo {
    pub name: String,
    pub public_key: String,
    pub fingerprint: String,
    pub comment: String,
    pub has_private: bool,
    /// 鍵の置き場所: windows / wsl
    pub source: String,
    /// source が wsl のときのディストリビューション名
    pub distro: Option<String>,
    /// git側から見た秘密鍵のパス（WSLはLinuxパス）。手元に無いサーバー側の鍵では空
    pub key_path: String,
}

fn key_info(name: &str, pub_text: &str, has_private: bool) -> Option<SshKeyInfo> {
    let pk = PublicKey::from_openssh(pub_text.trim()).ok()?;
    let comment = pk.comment().to_string();
    Some(SshKeyInfo {
        name: name.to_string(),
        public_key: pub_text.trim().to_string(),
        fingerprint: pk.fingerprint(HashAlg::Sha256).to_string(),
        comment,
        has_private,
        source: "windows".to_string(),
        distro: None,
        key_path: String::new(),
    })
}

/// 手元のSSHフォルダにある鍵として、置き場所の情報を付ける
fn with_location(mut info: SshKeyInfo, dir: &str) -> SshKeyInfo {
    if let Some(w) = wsl::parse_wsl_unc(dir) {
        info.source = "wsl".to_string();
        info.key_path = format!("{}/{}", w.linux.trim_end_matches('/'), info.name);
        info.distro = Some(w.distro);
    } else {
        info.key_path = Path::new(dir)
            .join(&info.name)
            .to_string_lossy()
            .to_string();
    }
    info
}

/// フォルダ内の公開鍵を一覧にする。秘密鍵は有無だけを確認し、中身は読まない
fn list_keys_in(dir_text: &str) -> Result<Vec<SshKeyInfo>, String> {
    let dir = Path::new(dir_text);
    let mut keys = Vec::new();
    if !dir.exists() {
        return Ok(keys);
    }
    let entries = fs::read_dir(dir).map_err(|e| format!("SSHフォルダを読めません: {e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("pub") {
            if let Ok(text) = fs::read_to_string(&path) {
                let name = path
                    .file_stem()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_string();
                let has_private = dir.join(&name).exists();
                if let Some(info) = key_info(&name, &text, has_private) {
                    keys.push(with_location(info, dir_text));
                }
            }
        }
    }
    keys.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(keys)
}

/// WSL側 ~/.ssh の鍵一覧。読めなければ空にする
fn list_wsl_keys_inner(distro: &str) -> Vec<SshKeyInfo> {
    if wsl::validate_distro(distro).is_err() {
        return Vec::new();
    }
    let Some(home) = wsl::wsl_home(distro) else {
        return Vec::new();
    };
    let ssh_dir = format!("{}/.ssh", home.trim_end_matches('/'));
    list_keys_in(&wsl::unc_for(distro, &ssh_dir)).unwrap_or_default()
}

#[tauri::command]
pub async fn ssh_list_keys(app: tauri::AppHandle) -> Result<Vec<SshKeyInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || list_keys_in(&settings::load(&app)?.ssh_dir))
        .await
        .map_err(|e| format!("SSH鍵の一覧取得に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn ssh_list_wsl_keys(distro: String) -> Result<Vec<SshKeyInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || list_wsl_keys_inner(&distro))
        .await
        .map_err(|e| format!("SSH鍵の一覧取得に失敗しました: {e}"))
}

#[tauri::command]
pub fn ssh_generate(
    app: tauri::AppHandle,
    name: String,
    comment: String,
) -> Result<SshKeyInfo, String> {
    let s = settings::load(&app)?;
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_".contains(c))
    {
        return Err("鍵の名前は英数字と - _ だけ使えます".to_string());
    }
    let dir = Path::new(&s.ssh_dir);
    fs::create_dir_all(dir).map_err(|e| format!("SSHフォルダを作成できません: {e}"))?;
    let priv_path = dir.join(&name);
    let pub_path = dir.join(format!("{name}.pub"));
    if priv_path.exists() || pub_path.exists() {
        return Err("同名の鍵が既にあります".to_string());
    }
    let mut rng = rand::rngs::OsRng;
    let mut key = PrivateKey::random(&mut rng, Algorithm::Ed25519)
        .map_err(|e| format!("鍵を生成できません: {e}"))?;
    key.set_comment(comment.clone());
    let priv_text = key
        .to_openssh(LineEnding::LF)
        .map_err(|e| format!("秘密鍵を変換できません: {e}"))?;
    fs::write(&priv_path, priv_text.as_bytes()).map_err(|e| format!("秘密鍵を書けません: {e}"))?;
    set_private_perms(&priv_path);
    // WSL の .ssh へ書いた場合は WSL 側で 600 にしないと ssh に拒否される
    wsl::chmod600_wsl(&priv_path.to_string_lossy());
    let pub_text = key
        .public_key()
        .to_openssh()
        .map_err(|e| format!("公開鍵を変換できません: {e}"))?;
    fs::write(&pub_path, format!("{pub_text}\n"))
        .map_err(|e| format!("公開鍵を書けません: {e}"))?;
    key_info(&name, &pub_text, true)
        .map(|info| with_location(info, &s.ssh_dir))
        .ok_or_else(|| "生成した鍵を読めません".to_string())
}

#[cfg(unix)]
fn set_private_perms(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn set_private_perms(_path: &Path) {}

fn find_server(s: &Settings, name: &str) -> Result<ServerConfig, String> {
    s.servers
        .iter()
        .find(|sv| sv.name == name)
        .cloned()
        .ok_or_else(|| format!("サーバー「{name}」が設定にありません"))
}

/// identity_file が WSL のパス、または SSH フォルダが WSL のパスなら WSL の ssh を使う。
/// 戻り値は (distro, ssh に渡す identity パス)
fn wsl_ssh_context(s: &Settings, server: &ServerConfig) -> Option<(String, Option<String>)> {
    if let Some(w) = wsl::parse_wsl_unc(&server.identity_file) {
        return Some((w.distro, Some(w.linux)));
    }
    if let Some(w) = wsl::parse_wsl_unc(&s.ssh_dir) {
        let identity = if server.identity_file.is_empty() {
            None
        } else {
            Some(wsl::windows_to_wsl_path(&server.identity_file))
        };
        return Some((w.distro, identity));
    }
    None
}

fn ssh_args(server: &ServerConfig, identity: Option<&str>) -> Vec<String> {
    // user が空欄なら host は ssh config の名前（エイリアス）として扱い、
    // ポートや鍵は config 側の設定を優先する
    let alias_mode = server.user.trim().is_empty();
    let mut args = vec![
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "ConnectTimeout=15".to_string(),
        "-o".to_string(),
        "StrictHostKeyChecking=accept-new".to_string(),
    ];
    if !alias_mode || server.port != 22 {
        args.push("-p".to_string());
        args.push(server.port.to_string());
    }
    if let Some(id) = identity {
        if !id.is_empty() {
            args.push("-i".to_string());
            args.push(id.to_string());
            args.push("-o".to_string());
            args.push("IdentitiesOnly=yes".to_string());
        }
    }
    if alias_mode {
        args.push(server.host.clone());
    } else {
        args.push(format!("{}@{}", server.user, server.host));
    }
    args
}

fn run_ssh_script(s: &Settings, server: &ServerConfig, script: &str) -> Result<String, String> {
    let mut cmd = match wsl_ssh_context(s, server) {
        Some((distro, identity)) => {
            let mut c = Command::new("wsl.exe");
            c.args(["-d", &distro, "--", "ssh"]);
            c.args(ssh_args(server, identity.as_deref()));
            c
        }
        None => {
            let mut c = Command::new("ssh");
            let identity = if server.identity_file.is_empty() {
                None
            } else {
                Some(server.identity_file.as_str())
            };
            c.args(ssh_args(server, identity));
            c
        }
    };
    wsl::no_window(&mut cmd);
    let mut child = cmd
        .arg("bash -s")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("sshを起動できません: {e}"))?;
    child
        .stdin
        .as_mut()
        .ok_or_else(|| "sshの入力を開けません".to_string())?
        .write_all(script.as_bytes())
        .map_err(|e| format!("sshへ送れません: {e}"))?;
    let out = child
        .wait_with_output()
        .map_err(|e| format!("sshの結果を読めません: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    } else {
        Err(format!(
            "sshエラー: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

#[tauri::command]
pub fn server_list_keys(
    app: tauri::AppHandle,
    server_name: String,
) -> Result<Vec<SshKeyInfo>, String> {
    let s = settings::load(&app)?;
    let server = find_server(&s, &server_name)?;
    let text = run_ssh_script(
        &s,
        &server,
        "cat ~/.ssh/authorized_keys 2>/dev/null || true\n",
    )?;
    let mut keys = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(info) = key_info("", line, false) {
            keys.push(info);
        }
    }
    Ok(keys)
}

#[tauri::command]
pub fn server_distribute(
    app: tauri::AppHandle,
    server_name: String,
    public_key: String,
) -> Result<String, String> {
    let s = settings::load(&app)?;
    let server = find_server(&s, &server_name)?;
    let pk = PublicKey::from_openssh(public_key.trim())
        .map_err(|_| "公開鍵の形式が不正です".to_string())?;
    let fp = pk.fingerprint(HashAlg::Sha256).to_string();
    let script = format!(
        "mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys\nif grep -qF '{public_key}' ~/.ssh/authorized_keys; then echo ALREADY; else echo '{public_key}' >> ~/.ssh/authorized_keys; echo ADDED; fi\n"
    );
    let out = run_ssh_script(&s, &server, &script)?;
    if out.contains("ALREADY") {
        Ok(format!("既に登録済みです（{fp}）"))
    } else {
        Ok(format!("登録しました（{fp}）"))
    }
}

#[tauri::command]
pub fn server_remove(
    app: tauri::AppHandle,
    server_name: String,
    public_key: String,
) -> Result<String, String> {
    let s = settings::load(&app)?;
    let server = find_server(&s, &server_name)?;
    let pk = PublicKey::from_openssh(public_key.trim())
        .map_err(|_| "公開鍵の形式が不正です".to_string())?;
    let fp = pk.fingerprint(HashAlg::Sha256).to_string();
    let script = format!(
        "if [ -f ~/.ssh/authorized_keys ]; then grep -vF '{public_key}' ~/.ssh/authorized_keys > ~/.ssh/authorized_keys.kagiya && mv ~/.ssh/authorized_keys.kagiya ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys; echo REMOVED; else echo NOFILE; fi\n"
    );
    let out = run_ssh_script(&s, &server, &script)?;
    if out.contains("NOFILE") {
        Ok("authorized_keysがありませんでした".to_string())
    } else {
        Ok(format!("削除しました（{fp}）"))
    }
}

pub fn _unused(_p: PathBuf) {}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILM+rvN+ot98qgEN796jTiQfZfG1KaT0PtFDJ/XFSqti test";

    #[test]
    fn lists_keys_with_location() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.pub"), KEY).unwrap();
        fs::write(dir.path().join("a"), "").unwrap();
        fs::write(dir.path().join("b.pub"), KEY).unwrap();
        let keys = list_keys_in(&dir.path().to_string_lossy()).unwrap();
        assert_eq!(keys.len(), 2);
        assert!(keys
            .iter()
            .all(|k| k.source == "windows" && k.distro.is_none()));
        assert_eq!(Path::new(&keys[0].key_path), dir.path().join("a"));
        assert_eq!(Path::new(&keys[1].key_path), dir.path().join("b"));
        assert!(keys[0].has_private && !keys[1].has_private);
    }

    #[test]
    fn wsl_folder_keys_use_linux_path() {
        let info = key_info("id", KEY, true).unwrap();
        assert_eq!(info.key_path, "");
        let info = with_location(info, r"\\wsl.localhost\Ubuntu\home\you\.ssh");
        assert_eq!(info.source, "wsl");
        assert_eq!(info.distro.as_deref(), Some("Ubuntu"));
        assert_eq!(info.key_path, "/home/you/.ssh/id");
    }
}
