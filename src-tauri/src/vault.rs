use crate::settings;
use crate::wsl;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use tauri::Manager;

// vault（Vaultwarden / Bitwarden互換）への登録は、同梱する Bitwarden CLI（bw、GPL-3.0）で行う。
// 暗号化・同期の処理を自前実装せず、公式CLIに任せることでブラウザ拡張と同じ形式で登録できる。
// マスターパスワードは保存しない。unlockで得たセッショントークンだけをメモリに保持する。

const KEYRING_CLIENT_ID: &str = "vault-client-id";
const KEYRING_CLIENT_SECRET: &str = "vault-client-secret";

static SESSION: Mutex<Option<String>> = Mutex::new(None);
/// 接続時に取得したメールアドレスのキャッシュ。状態確認のたびにbw（Node）を
/// 起動するとメインスレッドを塞いで入力が重くなるため、ここから返す。
static USER_EMAIL: Mutex<Option<String>> = Mutex::new(None);

#[derive(Debug, Clone, Serialize)]
pub struct VaultStatus {
    pub configured: bool,
    pub has_api_key: bool,
    pub unlocked: bool,
    pub server_url: String,
    pub user_email: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct VaultLoginItem {
    pub name: String,
    pub url: String,
    pub username: String,
    pub password: String,
    pub notes: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct VaultDuplicate {
    pub name: String,
    pub uris: Vec<String>,
}

fn bw_path() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| format!("実行ファイルの場所を取得できません: {e}"))?;
    let dir = exe
        .parent()
        .ok_or_else(|| "実行ファイルのフォルダを取得できません".to_string())?;
    for name in ["bw.exe", "bw"] {
        let p = dir.join(name);
        if p.exists() {
            return Ok(p);
        }
    }
    // 開発時（tauri dev）: src-tauri/binaries 配下のターゲット付き名前
    for name in [
        "bw-x86_64-pc-windows-msvc.exe",
        "bw-x86_64-unknown-linux-gnu",
        "bw-aarch64-apple-darwin",
    ] {
        let p = dir.join("binaries").join(name);
        if p.exists() {
            return Ok(p);
        }
        let p = dir.join("../../binaries").join(name);
        if p.exists() {
            return Ok(p);
        }
    }
    Err("同梱のBitwarden CLI（bw）が見つかりません".to_string())
}

fn bw_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("設定フォルダを取得できません: {e}"))?
        .join("bw-cli");
    std::fs::create_dir_all(&dir).map_err(|e| format!("bw用フォルダを作成できません: {e}"))?;
    Ok(dir)
}

struct BwOutput {
    success: bool,
    stdout: String,
    stderr: String,
}

/// bw を実行する。秘密は引数ではなく環境変数と標準入力で渡す。
fn run_bw(
    app: &tauri::AppHandle,
    args: &[&str],
    envs: &[(&str, &str)],
    stdin_data: Option<&str>,
) -> Result<BwOutput, String> {
    let mut cmd = Command::new(bw_path()?);
    cmd.args(args)
        .env("BITWARDENCLI_APPDATA_DIR", bw_data_dir(app)?)
        .env("BW_NOINTERACTION", "true")
        .stdin(if stdin_data.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    wsl::no_window(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Bitwarden CLIを起動できません: {e}"))?;
    if let Some(data) = stdin_data {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(data.as_bytes());
        }
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("Bitwarden CLIの実行に失敗: {e}"))?;
    Ok(BwOutput {
        success: out.status.success(),
        stdout: String::from_utf8_lossy(&out.stdout).trim().to_string(),
        stderr: String::from_utf8_lossy(&out.stderr).trim().to_string(),
    })
}

pub(crate) fn session_token() -> Result<String, String> {
    SESSION
        .lock()
        .map_err(|_| "セッション状態を取得できません".to_string())?
        .clone()
        .ok_or_else(|| "vaultがロックされています。パスワードタブで接続テスト（unlock）をしてください".to_string())
}

fn set_session(token: Option<String>) {
    if let Ok(mut s) = SESSION.lock() {
        *s = token;
    }
}

fn bw_status(app: &tauri::AppHandle) -> Result<Value, String> {
    let out = run_bw(app, &["status"], &[], None)?;
    if !out.success {
        return Err(format!("bw statusに失敗しました: {}", out.stderr));
    }
    serde_json::from_str(&out.stdout).map_err(|e| format!("bw statusの応答を読めません: {e}"))
}

#[tauri::command]
pub fn vault_status(app: tauri::AppHandle) -> Result<VaultStatus, String> {
    let s = settings::load(&app)?;
    let has_api_key = settings::keyring_get(KEYRING_CLIENT_ID).is_ok()
        && settings::keyring_get(KEYRING_CLIENT_SECRET).is_ok();
    let unlocked = SESSION
        .lock()
        .map(|g| g.is_some())
        .unwrap_or(false);
    let user_email = USER_EMAIL
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .unwrap_or_default();
    Ok(VaultStatus {
        configured: !s.vault_url.trim().is_empty(),
        has_api_key,
        unlocked,
        server_url: s.vault_url,
        user_email,
    })
}

/// 個人APIキー（client_id / client_secret）をOSの資格情報ストアへ保存する
#[tauri::command]
pub fn vault_set_api_key(client_id: String, client_secret: String) -> Result<(), String> {
    if client_id.trim().is_empty() || client_secret.trim().is_empty() {
        return Err("client_idとclient_secretの両方を入力してください".to_string());
    }
    settings::keyring_set(KEYRING_CLIENT_ID, client_id.trim())?;
    settings::keyring_set(KEYRING_CLIENT_SECRET, client_secret.trim())?;
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
pub struct VaultApiKey {
    pub client_id: String,
    pub client_secret: String,
}

/// 保存済みの個人APIキーを資格情報ストアから読み出す（接続先確認用）。
/// 画面側では既定で伏せ字にし、表示ボタンで一時表示する。
const KEYRING_REVEAL_HASH: &str = "vault-reveal-password-hash";

fn hash_reveal_password(password: &str) -> Result<String, String> {
    use argon2::password_hash::{rand_core::OsRng, PasswordHasher, SaltString};
    let salt = SaltString::generate(&mut OsRng);
    argon2::Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| format!("呼び出し用パスワードを保存できません: {e}"))
}

fn verify_reveal_password(password: &str, hash: &str) -> bool {
    use argon2::password_hash::{PasswordHash, PasswordVerifier};
    let Ok(parsed) = PasswordHash::new(hash) else {
        return false;
    };
    argon2::Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok()
}

/// 呼び出し用パスワードが登録済みかどうか
#[tauri::command]
pub fn vault_reveal_password_status() -> bool {
    settings::keyring_get(KEYRING_REVEAL_HASH).is_ok()
}

/// 呼び出し用パスワードを登録・変更する。平文は保存せずArgon2idハッシュのみ保存する。
/// 既に登録済みの場合は現在のパスワードの照合を求める。
#[tauri::command]
pub fn vault_set_reveal_password(
    current_password: Option<String>,
    new_password: String,
) -> Result<(), String> {
    if new_password.len() < 8 {
        return Err("呼び出し用パスワードは8文字以上にしてください".to_string());
    }
    if let Ok(existing) = settings::keyring_get(KEYRING_REVEAL_HASH) {
        let current = current_password.unwrap_or_default();
        if !verify_reveal_password(&current, &existing) {
            return Err("現在の呼び出し用パスワードが違います".to_string());
        }
    }
    let hash = hash_reveal_password(&new_password)?;
    settings::keyring_set(KEYRING_REVEAL_HASH, &hash)
}

/// 保存済みの個人APIキーを資格情報ストアから読み出す（接続先確認用）。
/// 呼び出し用パスワードの照合ができたときだけ返す。
#[tauri::command]
pub fn vault_get_api_key(reveal_password: String) -> Result<VaultApiKey, String> {
    let hash = settings::keyring_get(KEYRING_REVEAL_HASH).map_err(|_| {
        "呼び出し用パスワードが未登録です。先に登録してください".to_string()
    })?;
    if !verify_reveal_password(&reveal_password, &hash) {
        return Err("呼び出し用パスワードが違います".to_string());
    }
    let client_id = settings::keyring_get(KEYRING_CLIENT_ID)
        .map_err(|_| "個人APIキーが未保存です".to_string())?;
    let client_secret = settings::keyring_get(KEYRING_CLIENT_SECRET)
        .map_err(|_| "個人APIキーが未保存です".to_string())?;
    Ok(VaultApiKey {
        client_id,
        client_secret,
    })
}


/// vault接続エラーの案内。既存トンネル（kagiya管理外）使用中のTLS失敗は向き先違いの可能性を添える。
fn connect_error(context: &str, detail: &str) -> String {
    let lower = detail.to_lowercase();
    let tls = lower.contains("tls")
        || lower.contains("ssl")
        || lower.contains("eproto")
        || lower.contains("certificate");
    if tls && crate::tunnel::is_external() {
        format!(
            "{context}: {detail}\n既存の接続（kagiya管理外のトンネル）を使用中のため、そのトンネルの向き先がvaultのTLS受け口と違う可能性があります。手動トンネルを止めてkagiyaに張り直させるか、向き先を確認してください"
        )
    } else {
        format!("{context}: {detail}")
    }
}

/// 接続テスト: サーバー設定 → APIキーでログイン → マスターパスワードでunlock → sync
fn vault_connect_inner(app: tauri::AppHandle, master_password: String) -> Result<String, String> {
    // SSHトンネルが有効なら、落ちていたら張り直してから接続する
    crate::tunnel::ensure_for_vault(&app)?;
    let s = settings::load(&app)?;
    let url = s.vault_url.trim().trim_end_matches('/');
    if url.is_empty() {
        return Err("vaultのURLが未設定です。設定タブで入力してください".to_string());
    }
    if master_password.is_empty() {
        return Err("マスターパスワードを入力してください".to_string());
    }
    let client_id = settings::keyring_get(KEYRING_CLIENT_ID)
        .map_err(|_| "個人APIキーが未保存です。設定タブで保存してください".to_string())?;
    let client_secret = settings::keyring_get(KEYRING_CLIENT_SECRET)
        .map_err(|_| "個人APIキーが未保存です。設定タブで保存してください".to_string())?;

    // サーバーURLが変わっていたら、既存セッションを切ってから設定し直す
    let status = bw_status(&app).unwrap_or_else(|_| json!({}));
    let current_server = status
        .get("serverUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let login_status = status
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("unauthenticated");
    // bw config server はログイン済みだと "Logout required before server config
    // update" で失敗する。URLが既に一致していれば設定自体をスキップし、
    // URLが変わる場合だけlogoutしてから設定する。
    let server_matches = !current_server.is_empty()
        && current_server.trim_end_matches('/') == url;
    if !server_matches {
        if login_status != "unauthenticated" {
            let _ = run_bw(&app, &["logout"], &[], None);
            set_session(None);
        }
        let out = run_bw(&app, &["config", "server", url], &[], None)?;
        if !out.success {
            // 状態判定が古くてlogout漏れした場合の保険: logoutして1回だけ再試行
            if out.stderr.contains("Logout required") {
                let _ = run_bw(&app, &["logout"], &[], None);
                set_session(None);
                let retry = run_bw(&app, &["config", "server", url], &[], None)?;
                if !retry.success {
                    return Err(connect_error("サーバー設定に失敗しました", &retry.stderr));
                }
            } else {
                return Err(connect_error("サーバー設定に失敗しました", &out.stderr));
            }
        }
    }

    let status = bw_status(&app)?;
    let login_status = status
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("unauthenticated");
    if login_status == "unauthenticated" {
        let out = run_bw(
            &app,
            &["login", "--apikey"],
            &[
                ("BW_CLIENTID", &client_id),
                ("BW_CLIENTSECRET", &client_secret),
            ],
            None,
        )?;
        if !out.success {
            return Err(connect_error("APIキーでのログインに失敗しました", &out.stderr));
        }
    }

    let out = run_bw(
        &app,
        &["unlock", "--passwordenv", "BW_PASSWORD", "--raw"],
        &[("BW_PASSWORD", &master_password)],
        None,
    )?;
    if !out.success || out.stdout.is_empty() {
        return Err(format!(
            "unlockに失敗しました（マスターパスワードを確認してください）: {}",
            out.stderr
        ));
    }
    let session = out.stdout;
    let out = run_bw(&app, &["sync"], &[("BW_SESSION", &session)], None)?;
    if !out.success {
        return Err(connect_error("syncに失敗しました", &out.stderr));
    }
    set_session(Some(session));
    let email = bw_status(&app)
        .ok()
        .and_then(|v| {
            v.get("userEmail")
                .and_then(|e| e.as_str())
                .map(|e| e.to_string())
        })
        .unwrap_or_default();
    if let Ok(mut g) = USER_EMAIL.lock() {
        *g = if email.is_empty() { None } else { Some(email.clone()) };
    }
    if email.is_empty() {
        Ok("vaultへ接続しました（ログイン・unlock・sync完了）".to_string())
    } else {
        Ok(format!(
            "vaultへ接続しました（{email} / ログイン・unlock・sync完了）"
        ))
    }
}

/// vaultをロックする（セッション破棄）
fn vault_lock_inner(app: tauri::AppHandle) -> Result<(), String> {
    if let Ok(session) = session_token() {
        let _ = run_bw(&app, &["lock"], &[("BW_SESSION", &session)], None);
    }
    set_session(None);
    crate::browser_import::clear();
    Ok(())
}

pub(crate) fn host_of(url: &str) -> String {
    let u = url.trim();
    let rest = u.split("://").nth(1).unwrap_or(u);
    rest.split(['/', ':', '?', '#'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// 同名または同ホストの既存項目を探す（重複登録の警告用）
fn vault_find_duplicates_inner(
    app: tauri::AppHandle,
    name: String,
    url: String,
) -> Result<Vec<VaultDuplicate>, String> {
    crate::tunnel::ensure_for_vault(&app)?;
    let session = session_token()?;
    let out = run_bw(
        &app,
        &["list", "items"],
        &[("BW_SESSION", &session)],
        None,
    )?;
    if !out.success {
        return Err(format!("既存項目の取得に失敗しました: {}", out.stderr));
    }
    let items: Value =
        serde_json::from_str(&out.stdout).map_err(|e| format!("項目一覧を読めません: {e}"))?;
    let host = host_of(&url);
    let mut found = Vec::new();
    if let Some(arr) = items.as_array() {
        for item in arr {
            let item_name = item.get("name").and_then(|n| n.as_str()).unwrap_or("");
            let uris: Vec<String> = item
                .get("login")
                .and_then(|l| l.get("uris"))
                .and_then(|u| u.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|u| u.get("uri").and_then(|x| x.as_str()).map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let same_name = !name.trim().is_empty()
                && item_name.eq_ignore_ascii_case(name.trim());
            let same_host = !host.is_empty() && uris.iter().any(|u| host_of(u) == host);
            if same_name || same_host {
                found.push(VaultDuplicate {
                    name: item_name.to_string(),
                    uris,
                });
            }
        }
    }
    Ok(found)
}

/// ログイン項目をvaultへ登録する（ブラウザ拡張で自動入力できるlogin型・URIs付き）
fn vault_create_login_inner(app: tauri::AppHandle, item: VaultLoginItem) -> Result<String, String> {
    crate::tunnel::ensure_for_vault(&app)?;
    let session = session_token()?;
    if item.name.trim().is_empty() {
        return Err("名前を入力してください".to_string());
    }
    if item.username.trim().is_empty() {
        return Err("ユーザー名を入力してください".to_string());
    }
    if item.password.is_empty() {
        return Err("パスワードを入力してください".to_string());
    }
    let uris = if item.url.trim().is_empty() {
        json!([])
    } else {
        json!([{ "match": null, "uri": item.url.trim() }])
    };
    let payload = json!({
        "organizationId": null,
        "collectionIds": null,
        "folderId": null,
        "type": 1,
        "name": item.name.trim(),
        "notes": if item.notes.trim().is_empty() { Value::Null } else { json!(item.notes) },
        "favorite": false,
        "fields": [],
        "login": {
            "uris": uris,
            "username": item.username.trim(),
            "password": item.password,
            "totp": null
        },
        "reprompt": 0
    });
    // bw encode でbase64化し、標準入力で bw create item へ渡す（引数に秘密を載せない）
    let enc = run_bw(
        &app,
        &["encode"],
        &[],
        Some(&payload.to_string()),
    )?;
    if !enc.success {
        return Err(format!("項目のエンコードに失敗しました: {}", enc.stderr));
    }
    let out = run_bw(
        &app,
        &["create", "item"],
        &[("BW_SESSION", &session)],
        Some(&enc.stdout),
    )?;
    if !out.success {
        return Err(format!("vaultへの登録に失敗しました: {}", out.stderr));
    }
    // 登録直後にsyncして、ブラウザ拡張側へすぐ届くようにする
    let _ = run_bw(&app, &["sync"], &[("BW_SESSION", &session)], None);
    Ok(format!("「{}」をvaultへ登録しました", item.name.trim()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reveal_password_hash_verifies() {
        let hash = hash_reveal_password("correct horse battery").unwrap();
        assert!(verify_reveal_password("correct horse battery", &hash));
        assert!(!verify_reveal_password("wrong password", &hash));
        assert!(!hash.contains("correct horse"));
    }

    #[test]
    fn connect_error_without_external_tunnel_is_plain() {
        // テスト環境では外部トンネル状態ではないため、案内は付かない
        let msg = connect_error("ログインに失敗しました", "tlsv1 alert internal error");
        assert_eq!(msg, "ログインに失敗しました: tlsv1 alert internal error");
    }

    #[test]
    fn sync_plain_text_success_is_ok() {
        // bw sync 成功時はJSONではなく平文が返る。成功として扱うこと
        assert!(sync_result(true, "Syncing complete.", "").is_ok());
        assert!(sync_result(true, "", "").is_ok());
    }

    #[test]
    fn sync_failure_reports_reason() {
        let err = sync_result(false, "Syncing failed: {\"message\":\"x\"}", "").unwrap_err();
        assert!(err.contains("Syncing failed"), "{err}");
        let err = sync_result(false, "", "Not authenticated.").unwrap_err();
        assert!(err.contains("Not authenticated."), "{err}");
        // stderrがあればそちらを優先する
        let err = sync_result(false, "stdout側", "stderr側").unwrap_err();
        assert!(err.contains("stderr側"), "{err}");
        assert_eq!(sync_result(false, "", "").unwrap_err(), "syncに失敗しました");
    }

    #[test]
    fn host_extraction() {
        assert_eq!(host_of("https://example.com/login"), "example.com");
        assert_eq!(host_of("https://vault.example.com:8443/"), "vault.example.com");
        assert_eq!(host_of("example.com/path"), "example.com");
        assert_eq!(host_of(""), "");
    }
}

/// bw のサブコマンドをセッション付きで実行し、JSON応答を返す共通処理
pub(crate) fn bw_json(app: &tauri::AppHandle, args: &[&str], stdin_data: Option<&str>) -> Result<Value, String> {
    crate::tunnel::ensure_for_vault(app)?;
    let session = session_token()?;
    let out = run_bw(app, args, &[("BW_SESSION", &session)], stdin_data)?;
    if !out.success {
        return Err(format!("vault操作に失敗しました: {}", out.stderr));
    }
    if out.stdout.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(&out.stdout).map_err(|e| format!("vaultの応答を読めません: {e}"))
}

fn bw_encode(app: &tauri::AppHandle, payload: &Value) -> Result<String, String> {
    let enc = run_bw(app, &["encode"], &[], Some(&payload.to_string()))?;
    if !enc.success {
        return Err(format!("項目のエンコードに失敗しました: {}", enc.stderr));
    }
    Ok(enc.stdout)
}

/// 項目一覧（trash=true でゴミ箱）。タグはカスタムフィールド「kagiya:tags」に
/// カンマ区切りで保持する（Bitwardenにタグ概念が無いため。複数タグ可で、
/// ブラウザ拡張やWeb画面では通常のカスタムフィールドとして見えるだけで壊れない）。
fn vault_list_items_inner(app: tauri::AppHandle, trash: bool) -> Result<Value, String> {
    if trash {
        bw_json(&app, &["list", "items", "--trash"], None)
    } else {
        bw_json(&app, &["list", "items"], None)
    }
}

fn vault_list_folders_inner(app: tauri::AppHandle) -> Result<Value, String> {
    bw_json(&app, &["list", "folders"], None)
}

fn vault_create_folder_inner(app: tauri::AppHandle, name: String) -> Result<Value, String> {
    if name.trim().is_empty() {
        return Err("フォルダ名を入力してください".to_string());
    }
    let payload = json!({ "name": name.trim() });
    let encoded = bw_encode(&app, &payload)?;
    bw_json(&app, &["create", "folder"], Some(&encoded))
}

fn vault_delete_folder_inner(app: tauri::AppHandle, id: String) -> Result<(), String> {
    bw_json(&app, &["delete", "folder", &id], None)?;
    Ok(())
}

/// 項目の新規作成・編集。id が空なら作成、あれば編集。
/// 画面側が一覧で受け取った項目オブジェクトをそのまま送るため、
/// 未知のフィールドも保持したまま bw へ渡せる。
fn vault_save_item_inner(app: tauri::AppHandle, item: Value) -> Result<Value, String> {
    let name = item.get("name").and_then(|n| n.as_str()).unwrap_or("").trim();
    if name.is_empty() {
        return Err("名前を入力してください".to_string());
    }
    let id = item
        .get("id")
        .and_then(|i| i.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let encoded = bw_encode(&app, &item)?;
    let saved = save_encoded_item(&app, &id, &encoded)?;
    let _ = bw_sync(&app);
    Ok(saved)
}

/// bw sync の結果判定。成功時はJSONではなく平文「Syncing complete.」が
/// 返るため、bw_jsonを通すと成功でも応答パース失敗になる。終了コードで
/// 判定し、失敗理由はstderr、無ければstdout（「Syncing failed: ...」等）を出す。
fn sync_result(success: bool, stdout: &str, stderr: &str) -> Result<(), String> {
    if success {
        return Ok(());
    }
    let reason = if stderr.trim().is_empty() {
        stdout.trim()
    } else {
        stderr.trim()
    };
    if reason.is_empty() {
        Err("syncに失敗しました".to_string())
    } else {
        Err(format!("syncに失敗しました: {reason}"))
    }
}

/// 応答がJSONではないため、bw_jsonを通さず成否だけを見る
pub(crate) fn bw_sync(app: &tauri::AppHandle) -> Result<(), String> {
    crate::tunnel::ensure_for_vault(app)?;
    let session = session_token()?;
    let out = run_bw(app, &["sync"], &[("BW_SESSION", &session)], None)?;
    sync_result(out.success, &out.stdout, &out.stderr)
}

/// base64化済みの項目を登録（idが空）または編集する。syncは呼び出し側で行う
pub(crate) fn save_encoded_item(app: &tauri::AppHandle, id: &str, encoded: &str) -> Result<Value, String> {
    if id.is_empty() {
        bw_json(app, &["create", "item"], Some(encoded))
    } else {
        bw_json(app, &["edit", "item", id], Some(encoded))
    }
}

/// 項目をゴミ箱へ移動する（permanent=true で完全削除）
fn vault_delete_item_inner(app: tauri::AppHandle, id: String, permanent: bool) -> Result<(), String> {
    if permanent {
        bw_json(&app, &["delete", "item", &id, "--permanent"], None)?;
    } else {
        bw_json(&app, &["delete", "item", &id], None)?;
    }
    let _ = bw_sync(&app);
    Ok(())
}

fn vault_restore_item_inner(app: tauri::AppHandle, id: String) -> Result<(), String> {
    bw_json(&app, &["restore", "item", &id], None)?;
    let _ = bw_sync(&app);
    Ok(())
}

/// TOTP設定済み項目のワンタイムコードを取得する
fn vault_get_totp_inner(app: tauri::AppHandle, id: String) -> Result<String, String> {
    crate::tunnel::ensure_for_vault(&app)?;
    let session = session_token()?;
    let out = run_bw(&app, &["get", "totp", &id], &[("BW_SESSION", &session)], None)?;
    if !out.success {
        return Err(format!("TOTPコードを取得できません: {}", out.stderr));
    }
    Ok(out.stdout)
}

fn vault_sync_inner(app: tauri::AppHandle) -> Result<(), String> {
    bw_sync(&app)
}

#[tauri::command]
pub async fn vault_connect(app: tauri::AppHandle, master_password: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || vault_connect_inner(app, master_password))
        .await
        .map_err(|e| format!("vault操作の実行に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn vault_lock(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || vault_lock_inner(app))
        .await
        .map_err(|e| format!("vault操作の実行に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn vault_find_duplicates(app: tauri::AppHandle, name: String, url: String) -> Result<Vec<VaultDuplicate>, String> {
    tauri::async_runtime::spawn_blocking(move || vault_find_duplicates_inner(app, name, url))
        .await
        .map_err(|e| format!("vault操作の実行に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn vault_create_login(app: tauri::AppHandle, item: VaultLoginItem) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || vault_create_login_inner(app, item))
        .await
        .map_err(|e| format!("vault操作の実行に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn vault_list_items(app: tauri::AppHandle, trash: bool) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || vault_list_items_inner(app, trash))
        .await
        .map_err(|e| format!("vault操作の実行に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn vault_list_folders(app: tauri::AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || vault_list_folders_inner(app))
        .await
        .map_err(|e| format!("vault操作の実行に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn vault_create_folder(app: tauri::AppHandle, name: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || vault_create_folder_inner(app, name))
        .await
        .map_err(|e| format!("vault操作の実行に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn vault_delete_folder(app: tauri::AppHandle, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || vault_delete_folder_inner(app, id))
        .await
        .map_err(|e| format!("vault操作の実行に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn vault_save_item(app: tauri::AppHandle, item: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || vault_save_item_inner(app, item))
        .await
        .map_err(|e| format!("vault操作の実行に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn vault_delete_item(app: tauri::AppHandle, id: String, permanent: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || vault_delete_item_inner(app, id, permanent))
        .await
        .map_err(|e| format!("vault操作の実行に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn vault_restore_item(app: tauri::AppHandle, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || vault_restore_item_inner(app, id))
        .await
        .map_err(|e| format!("vault操作の実行に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn vault_get_totp(app: tauri::AppHandle, id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || vault_get_totp_inner(app, id))
        .await
        .map_err(|e| format!("vault操作の実行に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn vault_sync(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || vault_sync_inner(app))
        .await
        .map_err(|e| format!("vault操作の実行に失敗しました: {e}"))?
}
