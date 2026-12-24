//! ブラウザに保存されたログインの取り込み。
//!
//! 読み取ったパスワードはRust側のメモリだけに置き、画面へは件数・URL・ユーザー名しか渡さない。
//! 保管は1回分だけで、登録済みの項目から順に破棄し、完了・中止・vaultロックで残りも破棄する。

mod chrome;
mod csv_file;
mod firefox;

use crate::vault;
use base64::Engine;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use zeroize::{Zeroize, Zeroizing};

const TAG_FIELD: &str = "kagiya:tags";
const IMPORTED_TAG: &str = "imported";

struct Entry {
    url: String,
    username: String,
    password: Zeroizing<String>,
    name: String,
    notes: Zeroizing<String>,
    /// 同URL・同ユーザー名の既存項目
    existing_id: Option<String>,
}

impl Entry {
    /// サイトのログインとして扱えないもの（URLやパスワードが空、ブラウザ内部用）はNone
    fn new(
        url: &str,
        username: &str,
        password: Zeroizing<String>,
        name: &str,
        notes: &str,
    ) -> Option<Self> {
        let url = url.trim();
        if url.is_empty() || url.starts_with("chrome://") || password.is_empty() {
            return None;
        }
        // Androidアプリの項目は android://<署名ハッシュ>@<パッケージ名>/ の形で入っている
        let app = url
            .strip_prefix("android://")
            .map(|rest| rest.rsplit('@').next().unwrap_or(rest).trim_end_matches('/'));
        let (url, fallback) = match app {
            Some(package) => (format!("androidapp://{package}"), package.to_string()),
            None => {
                let host = vault::host_of(url);
                let short = host.strip_prefix("www.").unwrap_or(&host).to_string();
                (url.to_string(), short)
            }
        };
        let name = match (name.trim(), fallback.as_str()) {
            ("", "") => url.clone(),
            ("", host) => host.to_string(),
            (given, _) => given.to_string(),
        };
        Some(Self {
            url,
            username: username.trim().to_string(),
            password,
            name,
            notes: Zeroizing::new(notes.to_string()),
            existing_id: None,
        })
    }
}

#[derive(Default)]
struct Loaded {
    entries: Vec<Entry>,
    /// 復号や解析ができなかった件数
    unreadable: usize,
    /// ブラウザ側の追加保護（Chromeのv20形式）で対象外にした件数
    protected: usize,
}

enum LoadError {
    MasterPassword,
    Message(String),
}

impl From<String> for LoadError {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

struct Pending {
    token: u64,
    source: &'static str,
    entries: Vec<Option<Entry>>,
    saved: bool,
}

static PENDING: Mutex<Option<Pending>> = Mutex::new(None);
static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);

#[derive(Serialize)]
pub struct BrowserProfile {
    id: String,
    label: String,
}

#[derive(Serialize)]
pub struct BrowserSources {
    supported: bool,
    chrome: Vec<BrowserProfile>,
    firefox: Vec<BrowserProfile>,
}

#[derive(Serialize)]
pub struct PreviewEntry {
    index: usize,
    name: String,
    url: String,
    username: String,
    duplicate: bool,
}

#[derive(Serialize)]
pub struct BrowserPreview {
    token: u64,
    source: &'static str,
    entries: Vec<PreviewEntry>,
    unreadable: usize,
    protected: usize,
}

#[derive(Serialize)]
pub struct BrowserLoadResult {
    needs_master_password: bool,
    preview: Option<BrowserPreview>,
}

fn lock_pending() -> Result<MutexGuard<'static, Option<Pending>>, String> {
    PENDING
        .lock()
        .map_err(|_| "取り込み状態を取得できません".to_string())
}

/// 保管中の読み取り結果を破棄する
pub fn clear() {
    if let Ok(mut pending) = PENDING.lock() {
        *pending = None;
    }
}

fn copy_error(e: std::io::Error) -> String {
    // 32: 共有違反、33: ロック違反（Windows）
    if cfg!(windows) && matches!(e.raw_os_error(), Some(32) | Some(33)) {
        "ブラウザが使用中で読み取れません。ブラウザを終了してから再試行してください".to_string()
    } else {
        format!("保存データを一時コピーできません: {e}")
    }
}

/// SQLiteファイルを一時フォルダへコピーして開き、処理後に必ず削除する
fn with_db_copy<T>(
    source: &Path,
    read: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    let dir = tempfile::Builder::new()
        .prefix("kagiya-import-")
        .tempdir()
        .map_err(|e| format!("一時フォルダを作成できません: {e}"))?;
    let copy = dir.path().join("copy.db");
    std::fs::copy(source, &copy).map_err(copy_error)?;
    // 未反映の書き込みが残っていることがあるので、付随ファイルも一緒に写す
    let file_name = source
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    for suffix in ["-wal", "-journal"] {
        let side = source.with_file_name(format!("{file_name}{suffix}"));
        if side.exists() {
            std::fs::copy(&side, dir.path().join(format!("copy.db{suffix}")))
                .map_err(copy_error)?;
        }
    }
    let result = Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(|e| format!("保存データを開けません: {e}"))
        .and_then(|conn| read(&conn));
    dir.close()
        .map_err(|e| format!("一時コピーを削除できません: {e}"))?;
    result
}

/// 重複判定用のURL。スキームとホストの大文字小文字、既定ポート、末尾の/の違いだけを無視する
fn normalize_url(url: &str) -> String {
    let url = url.trim();
    let Some((scheme, rest)) = url.split_once("://") else {
        return url.trim_end_matches('/').to_string();
    };
    let scheme = scheme.to_ascii_lowercase();
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (host, path) = rest.split_at(end);
    let host = host.to_ascii_lowercase();
    let host = match scheme.as_str() {
        "https" => host.strip_suffix(":443").unwrap_or(&host),
        "http" => host.strip_suffix(":80").unwrap_or(&host),
        _ => host.as_str(),
    };
    format!("{scheme}://{host}{}", path.trim_end_matches('/'))
}

fn entry_key(url: &str, username: &str) -> (String, String) {
    (normalize_url(url), username.trim().to_string())
}

/// URL・ユーザー名・パスワードがすべて同じものを1件にまとめる。
/// パスワードが違うものは、どちらが正しいか決められないので両方残す
fn merge_identical(entries: Vec<Entry>) -> Vec<Entry> {
    let mut kept: Vec<Entry> = Vec::with_capacity(entries.len());
    let mut seen: HashMap<(String, String), Vec<usize>> = HashMap::new();
    for entry in entries {
        let same = seen
            .entry(entry_key(&entry.url, &entry.username))
            .or_default();
        if same
            .iter()
            .any(|&i| kept[i].password.as_str() == entry.password.as_str())
        {
            continue;
        }
        same.push(kept.len());
        kept.push(entry);
    }
    kept
}

/// 既存のログイン項目を (URL, ユーザー名) → id の表にする
fn existing_logins(items: &Value) -> HashMap<(String, String), String> {
    let mut found = HashMap::new();
    for item in items.as_array().into_iter().flatten() {
        if item["type"].as_i64() != Some(1) {
            continue;
        }
        let Some(id) = item["id"].as_str() else {
            continue;
        };
        let username = item["login"]["username"].as_str().unwrap_or("");
        for uri in item["login"]["uris"].as_array().into_iter().flatten() {
            if let Some(uri) = uri["uri"].as_str() {
                found
                    .entry(entry_key(uri, username))
                    .or_insert_with(|| id.to_string());
            }
        }
    }
    found
}

/// JSONに含まれる文字列（パスワードを含む）を消してから捨てる
fn wipe(mut value: Value) {
    fn visit(value: &mut Value) {
        match value {
            Value::String(s) => s.zeroize(),
            Value::Array(list) => list.iter_mut().for_each(visit),
            Value::Object(map) => map.values_mut().for_each(visit),
            _ => {}
        }
    }
    visit(&mut value);
}

fn add_tags(item: &mut Value, tags: &[&str]) {
    let Some(object) = item.as_object_mut() else {
        return;
    };
    let fields = object.entry("fields").or_insert_with(|| json!([]));
    if !fields.is_array() {
        *fields = json!([]);
    }
    let Some(fields) = fields.as_array_mut() else {
        return;
    };
    let mut all: Vec<String> = Vec::new();
    fields.retain(|field| {
        if field["name"].as_str() != Some(TAG_FIELD) {
            return true;
        }
        let value = field["value"].as_str().unwrap_or("");
        all.extend(
            value
                .split(',')
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty()),
        );
        false
    });
    for tag in tags {
        if !all.iter().any(|t| t == tag) {
            all.push(tag.to_string());
        }
    }
    fields.push(json!({ "name": TAG_FIELD, "value": all.join(", "), "type": 1 }));
}

fn new_item(entry: &Entry) -> Value {
    json!({
        "organizationId": null,
        "collectionIds": null,
        "folderId": null,
        "type": 1,
        "name": entry.name,
        "notes": if entry.notes.trim().is_empty() { Value::Null } else { json!(entry.notes.as_str()) },
        "favorite": false,
        "fields": [],
        "login": {
            "uris": [{ "match": null, "uri": entry.url }],
            "username": entry.username,
            "password": entry.password.as_str(),
            "totp": null
        },
        "reprompt": 0
    })
}

/// 読み取り結果を既存項目と照合して保管し、パスワードを除いた一覧を返す
fn prepare(
    app: &tauri::AppHandle,
    source: &'static str,
    loaded: Loaded,
) -> Result<BrowserPreview, String> {
    let items = vault::bw_json(app, &["list", "items"], None)?;
    let existing = existing_logins(&items);
    wipe(items);

    let mut entries = merge_identical(loaded.entries);
    for entry in &mut entries {
        entry.existing_id = existing
            .get(&entry_key(&entry.url, &entry.username))
            .cloned();
    }
    let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    let preview = BrowserPreview {
        token,
        source,
        entries: entries
            .iter()
            .enumerate()
            .map(|(index, entry)| PreviewEntry {
                index,
                name: entry.name.clone(),
                url: entry.url.clone(),
                username: entry.username.clone(),
                duplicate: entry.existing_id.is_some(),
            })
            .collect(),
        unreadable: loaded.unreadable,
        protected: loaded.protected,
    };
    let mut pending = lock_pending()?;
    // 読み取り中にvaultがロックされていたら、平文を保管しない
    vault::session_token()?;
    *pending = Some(Pending {
        token,
        source,
        entries: entries.into_iter().map(Some).collect(),
        saved: false,
    });
    Ok(preview)
}

fn sources() -> BrowserSources {
    BrowserSources {
        supported: cfg!(windows),
        chrome: chrome::data_dir()
            .map(|dir| chrome::profiles(&dir))
            .unwrap_or_default(),
        firefox: firefox::data_dir()
            .map(|dir| firefox::profiles(&dir))
            .unwrap_or_default(),
    }
}

/// 画面から受け取ったidは、実際に見つかったプロファイルと一致するときだけ使う
fn profile_dir(
    base: Option<PathBuf>,
    list: impl Fn(&Path) -> Vec<BrowserProfile>,
    id: &str,
) -> Result<(PathBuf, PathBuf), String> {
    let base = base.ok_or_else(|| "ブラウザからの直接読み取りはWindowsでのみ対応".to_string())?;
    if !list(&base).iter().any(|p| p.id == id) {
        return Err("プロファイルが見つかりません".to_string());
    }
    let dir = base.join(id);
    Ok((base, dir))
}

fn load_inner(
    app: tauri::AppHandle,
    browser: String,
    profile: String,
    master_password: Zeroizing<String>,
) -> Result<BrowserLoadResult, String> {
    clear();
    vault::session_token()?;
    let (source, loaded) = match browser.as_str() {
        "chrome" => {
            let (base, dir) = profile_dir(chrome::data_dir(), chrome::profiles, &profile)?;
            ("chrome", chrome::load(&base, &dir))
        }
        "firefox" => {
            let (_, dir) = profile_dir(firefox::data_dir(), firefox::profiles, &profile)?;
            ("firefox", firefox::load(&dir, &master_password))
        }
        _ => return Err("対応していないブラウザです".to_string()),
    };
    match loaded {
        Ok(loaded) => Ok(BrowserLoadResult {
            needs_master_password: false,
            preview: Some(prepare(&app, source, loaded)?),
        }),
        Err(LoadError::MasterPassword) => Ok(BrowserLoadResult {
            needs_master_password: true,
            preview: None,
        }),
        Err(LoadError::Message(message)) => Err(message),
    }
}

fn save_entry(
    app: &tauri::AppHandle,
    entry: &Entry,
    source: &str,
    overwrite: bool,
    tag: bool,
) -> Result<&'static str, String> {
    let (mut item, result) = match &entry.existing_id {
        Some(_) if !overwrite => return Ok("skipped"),
        Some(id) => {
            // 名前・メモ・フォルダなどは既存のまま、パスワードだけ差し替える
            let mut item = vault::bw_json(app, &["get", "item", id], None)?;
            if !item["login"].is_object() {
                wipe(item);
                return Err("既存項目を読み取れません".to_string());
            }
            item["login"]["password"] = json!(entry.password.as_str());
            (item, "updated")
        }
        None => (new_item(entry), "created"),
    };
    if tag {
        add_tags(&mut item, &[IMPORTED_TAG, source]);
    }
    let payload = Zeroizing::new(item.to_string());
    wipe(item);
    let encoded =
        Zeroizing::new(base64::engine::general_purpose::STANDARD.encode(payload.as_bytes()));
    let id = entry.existing_id.as_deref().unwrap_or("");
    wipe(vault::save_encoded_item(app, id, &encoded)?);
    Ok(result)
}

fn save_inner(
    app: tauri::AppHandle,
    token: u64,
    index: usize,
    overwrite: bool,
    tag: bool,
) -> Result<String, String> {
    // 取り出してから登録するので、同じ項目が二重に登録されることはない
    let (entry, source) = {
        let mut guard = lock_pending()?;
        let pending = guard
            .as_mut()
            .filter(|p| p.token == token)
            .ok_or_else(|| "取り込みは終了しています。もう一度読み取ってください".to_string())?;
        let entry = pending
            .entries
            .get_mut(index)
            .and_then(Option::take)
            .ok_or_else(|| "この項目は処理済みです".to_string())?;
        (entry, pending.source)
    };
    let result = save_entry(&app, &entry, source, overwrite, tag);
    let mut guard = lock_pending()?;
    if let Some(pending) = guard.as_mut().filter(|p| p.token == token) {
        match &result {
            Ok(kind) => pending.saved |= *kind != "skipped",
            // 再試行できるように戻す
            Err(_) => pending.entries[index] = Some(entry),
        }
    }
    result.map(str::to_string)
}

fn finish_inner(app: tauri::AppHandle, token: u64) -> Result<(), String> {
    let mut guard = lock_pending()?;
    let saved = guard
        .as_ref()
        .filter(|p| p.token == token)
        .map(|p| p.saved);
    if saved.is_some() {
        *guard = None;
    }
    drop(guard);
    if saved == Some(true) {
        vault::bw_sync(&app)?;
    }
    Ok(())
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("取り込みの実行に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn browser_import_sources() -> Result<BrowserSources, String> {
    blocking(|| Ok(sources())).await
}

#[tauri::command]
pub async fn browser_import_load(
    app: tauri::AppHandle,
    browser: String,
    profile: String,
    master_password: String,
) -> Result<BrowserLoadResult, String> {
    let master_password = Zeroizing::new(master_password);
    blocking(move || load_inner(app, browser, profile, master_password)).await
}

#[tauri::command]
pub async fn browser_import_load_csv(
    app: tauri::AppHandle,
    path: String,
) -> Result<BrowserPreview, String> {
    blocking(move || {
        clear();
        vault::session_token()?;
        let (source, loaded) = csv_file::load(Path::new(&path))?;
        prepare(&app, source, loaded)
    })
    .await
}

/// 1件を登録し、"created" / "updated" / "skipped" を返す
#[tauri::command]
pub async fn browser_import_save(
    app: tauri::AppHandle,
    token: u64,
    index: usize,
    overwrite: bool,
    tag: bool,
) -> Result<String, String> {
    blocking(move || save_inner(app, token, index, overwrite, tag)).await
}

/// 残りの平文を破棄し、登録があればvaultを同期する
#[tauri::command]
pub async fn browser_import_finish(app: tauri::AppHandle, token: u64) -> Result<(), String> {
    blocking(move || finish_inner(app, token)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(url: &str, username: &str, password: &str) -> Entry {
        Entry::new(url, username, Zeroizing::new(password.to_string()), "", "").unwrap()
    }

    #[test]
    fn url_normalization_keeps_meaningful_differences() {
        assert_eq!(
            normalize_url("HTTPS://Example.com:443/"),
            normalize_url("https://example.com")
        );
        assert_ne!(
            normalize_url("https://example.com/Login"),
            normalize_url("https://example.com/login")
        );
        assert_ne!(
            normalize_url("https://example.com/?t=a"),
            normalize_url("https://example.com/?t=b")
        );
        assert_ne!(
            normalize_url("https://example.com:8443"),
            normalize_url("https://example.com")
        );
    }

    #[test]
    fn entry_names_and_exclusions() {
        assert_eq!(entry("https://www.example.com/login", "u", "p").name, "example.com");
        let app = entry("android://hash==@com.example.app/", "u", "p");
        assert_eq!(app.url, "androidapp://com.example.app");
        assert_eq!(app.name, "com.example.app");
        let none = |url: &str, password: &str| {
            Entry::new(url, "u", Zeroizing::new(password.to_string()), "", "").is_none()
        };
        assert!(none("https://example.com", ""));
        assert!(none("", "p"));
        assert!(none("chrome://FirefoxAccounts", "p"));
    }

    #[test]
    fn merges_only_identical_passwords() {
        let merged = merge_identical(vec![
            entry("https://example.com/", "user", "one"),
            entry("https://example.com", "user", "one"),
            entry("https://example.com", "user", "two"),
            entry("https://example.com", "other", "one"),
        ]);
        assert_eq!(merged.len(), 3);
    }

    #[test]
    fn finds_existing_login_by_url_and_username() {
        let items = json!([
            { "id": "a", "type": 1, "login": {
                "username": "user", "uris": [{ "uri": "https://example.com/" }] } },
            { "id": "b", "type": 1, "login": { "username": null, "uris": null } },
            { "id": "c", "type": 2 }
        ]);
        let found = existing_logins(&items);
        assert_eq!(
            found.get(&entry_key("https://EXAMPLE.com", "user")).map(String::as_str),
            Some("a")
        );
        assert!(!found.contains_key(&entry_key("https://example.com", "other")));
    }

    #[test]
    fn tags_are_added_without_losing_existing_fields() {
        let mut item = json!({ "fields": [
            { "name": "memo", "value": "x", "type": 0 },
            { "name": TAG_FIELD, "value": "work, imported", "type": 1 }
        ] });
        add_tags(&mut item, &["imported", "chrome"]);
        assert_eq!(item["fields"].as_array().unwrap().len(), 2);
        assert_eq!(item["fields"][0]["name"], "memo");
        assert_eq!(item["fields"][1]["value"], "work, imported, chrome");

        let mut bare = json!({});
        add_tags(&mut bare, &["imported"]);
        assert_eq!(bare["fields"][0]["value"], "imported");
    }

    #[test]
    fn preview_never_contains_password() {
        let e = entry("https://example.com", "user", "secret-value");
        let preview = PreviewEntry {
            index: 0,
            name: e.name.clone(),
            url: e.url.clone(),
            username: e.username.clone(),
            duplicate: false,
        };
        assert!(!serde_json::to_string(&preview).unwrap().contains("secret-value"));
        assert_eq!(new_item(&e)["login"]["password"], "secret-value");
    }
}
