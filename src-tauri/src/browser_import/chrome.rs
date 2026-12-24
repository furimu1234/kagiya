//! Chromeの保存済みログイン（Login Data）の読み取り。
//!
//! v10形式はLocal Stateの鍵（DPAPIで保護）とAES-256-GCMで復号する。
//! v20形式はChrome自身だけが復号できるよう保護されているため、回避はせず件数だけ数え、
//! 画面でCSV書き出しを案内する。

use super::{with_db_copy, BrowserProfile, Entry, LoadError, Loaded};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine;
use rusqlite::types::ValueRef;
use rusqlite::Connection;
use serde_json::Value;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

/// 2つ目は、Googleアカウント側に保存されたパスワード
const LOGIN_FILES: [&str; 2] = ["Login Data", "Login Data For Account"];
const PREFIX_LEN: usize = 3;
const NONCE_LEN: usize = 12;

pub fn data_dir() -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    let local = std::env::var_os("LOCALAPPDATA")?;
    Some(PathBuf::from(local).join("Google").join("Chrome").join("User Data"))
}

fn local_state(base: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(base.join("Local State")).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn profiles(base: &Path) -> Vec<BrowserProfile> {
    let state = local_state(base).unwrap_or(Value::Null);
    let Ok(dirs) = std::fs::read_dir(base) else {
        return Vec::new();
    };
    let mut found: Vec<BrowserProfile> = dirs
        .flatten()
        .filter_map(|dir| {
            let id = dir.file_name().into_string().ok()?;
            let is_profile = id == "Default" || id.starts_with("Profile ");
            if !is_profile || !LOGIN_FILES.iter().any(|f| dir.path().join(f).is_file()) {
                return None;
            }
            let label = match state["profile"]["info_cache"][id.as_str()]["name"].as_str() {
                Some(name) if !name.is_empty() => format!("{name}（{id}）"),
                _ => id.clone(),
            };
            Some(BrowserProfile { id, label })
        })
        .collect();
    found.sort_by(|a, b| a.id.cmp(&b.id));
    found
}

/// Local Stateに書かれた、DPAPIで保護された鍵の本体を取り出す
fn protected_key(state: &Value) -> Option<Vec<u8>> {
    let encoded = state["os_crypt"]["encrypted_key"].as_str()?;
    let raw = base64::engine::general_purpose::STANDARD.decode(encoded).ok()?;
    raw.strip_prefix(b"DPAPI").map(<[u8]>::to_vec)
}

struct Row {
    url: String,
    username: String,
    password: Vec<u8>,
}

fn read_rows(conn: &Connection) -> Result<Vec<Row>, String> {
    const SELECT: &str = "SELECT origin_url, username_value, password_value FROM logins \
                          WHERE blacklisted_by_user = 0 ORDER BY ";
    // 古い版にはdate_password_modified列が無い
    let mut stmt = conn
        .prepare(&format!("{SELECT} date_password_modified, date_created"))
        .or_else(|_| conn.prepare(&format!("{SELECT} date_created")))
        .map_err(|e| format!("Chromeの保存データの形式に対応していません: {e}"))?;
    let bytes = |value: ValueRef<'_>| match value {
        ValueRef::Text(b) | ValueRef::Blob(b) => b.to_vec(),
        _ => Vec::new(),
    };
    let rows = stmt
        .query_map([], |row| {
            Ok(Row {
                url: String::from_utf8_lossy(&bytes(row.get_ref(0)?)).into_owned(),
                username: String::from_utf8_lossy(&bytes(row.get_ref(1)?)).into_owned(),
                password: bytes(row.get_ref(2)?),
            })
        })
        .map_err(|e| format!("Chromeの保存データを読めません: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Chromeの保存データを読めません: {e}"))?;
    Ok(rows)
}

enum Decrypted {
    Plain(Zeroizing<String>),
    Protected,
    Failed,
}

fn decrypt_password(
    blob: &[u8],
    key: Option<&[u8]>,
    unprotect: impl Fn(&[u8]) -> Option<Vec<u8>>,
) -> Decrypted {
    if blob.starts_with(b"v20") {
        return Decrypted::Protected;
    }
    let plain = if blob.starts_with(b"v10") || blob.starts_with(b"v11") {
        decrypt_gcm(&blob[PREFIX_LEN..], key)
    } else {
        // Chrome 80より前の形式は、値そのものがDPAPIで保護されている
        unprotect(blob)
    };
    match plain.map(String::from_utf8) {
        Some(Ok(text)) => Decrypted::Plain(Zeroizing::new(text)),
        _ => Decrypted::Failed,
    }
}

fn decrypt_gcm(body: &[u8], key: Option<&[u8]>) -> Option<Vec<u8>> {
    if body.len() < NONCE_LEN {
        return None;
    }
    let (nonce, sealed) = body.split_at(NONCE_LEN);
    let cipher = Aes256Gcm::new_from_slice(key?).ok()?;
    cipher.decrypt(Nonce::from_slice(nonce), sealed).ok()
}

pub fn load(base: &Path, profile: &Path) -> Result<Loaded, LoadError> {
    let key = local_state(base)
        .as_ref()
        .and_then(protected_key)
        .and_then(|k| dpapi_unprotect(&k))
        .map(Zeroizing::new);
    let mut loaded = Loaded::default();
    for file in LOGIN_FILES {
        let path = profile.join(file);
        if !path.is_file() {
            continue;
        }
        for row in with_db_copy(&path, read_rows)? {
            if row.password.is_empty() {
                continue;
            }
            match decrypt_password(&row.password, key.as_ref().map(|k| k.as_slice()), dpapi_unprotect) {
                Decrypted::Plain(password) => loaded
                    .entries
                    .extend(Entry::new(&row.url, &row.username, password, "", "")),
                Decrypted::Protected => loaded.protected += 1,
                Decrypted::Failed => loaded.unreadable += 1,
            }
        }
    }
    Ok(loaded)
}

/// 現在のWindowsユーザーの権限でDPAPIの保護を解く
#[cfg(windows)]
fn dpapi_unprotect(data: &[u8]) -> Option<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(data.len()).ok()?,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // SAFETY: inputは呼び出し中有効なdataを指し、APIは書き換えない。
    // 成功時のoutputはAPIが確保した領域で、写し取ってからLocalFreeで解放する。
    unsafe {
        let ok = CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        );
        if ok == 0 || output.pbData.is_null() {
            return None;
        }
        let plain = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let result = plain.to_vec();
        zeroize::Zeroize::zeroize(plain);
        LocalFree(output.pbData.cast());
        Some(result)
    }
}

#[cfg(not(windows))]
fn dpapi_unprotect(_data: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_dpapi(_: &[u8]) -> Option<Vec<u8>> {
        None
    }

    /// AES-256-GCMの公開テストベクタ（鍵・nonce・平文がすべて0）
    fn known_blob() -> Vec<u8> {
        let mut blob = b"v10".to_vec();
        blob.extend([0u8; NONCE_LEN]);
        blob.extend([
            0xce, 0xa7, 0x40, 0x3d, 0x4d, 0x60, 0x6b, 0x6e, 0x07, 0x4e, 0xc5, 0xd3, 0xba, 0xf3,
            0x9d, 0x18, 0xd0, 0xd1, 0xc8, 0xa7, 0x99, 0x99, 0x6b, 0xf0, 0x26, 0x5b, 0x98, 0xb5,
            0xd4, 0x8a, 0xb9, 0x19,
        ]);
        blob
    }

    #[test]
    fn decrypts_v10_known_vector() {
        match decrypt_password(&known_blob(), Some(&[0; 32]), no_dpapi) {
            Decrypted::Plain(text) => assert_eq!(text.as_bytes(), &[0u8; 16]),
            _ => panic!("復号できない"),
        }
    }

    #[test]
    fn rejects_bad_input_without_panicking() {
        let failed = |blob: &[u8], key: Option<&[u8]>| {
            matches!(decrypt_password(blob, key, no_dpapi), Decrypted::Failed)
        };
        let mut tampered = known_blob();
        *tampered.last_mut().unwrap() ^= 1;
        assert!(failed(&tampered, Some(&[0; 32])));
        assert!(failed(&known_blob(), Some(&[1; 32])));
        assert!(failed(&known_blob(), Some(&[0; 5])));
        assert!(failed(&known_blob(), None));
        assert!(failed(b"v10short", Some(&[0; 32])));
        assert!(failed(b"legacy", None));
    }

    #[test]
    fn v20_is_reported_as_protected() {
        assert!(matches!(
            decrypt_password(b"v20anything", Some(&[0; 32]), no_dpapi),
            Decrypted::Protected
        ));
    }

    #[test]
    fn legacy_value_goes_through_dpapi() {
        let fake = |_: &[u8]| Some(b"plain".to_vec());
        match decrypt_password(&[1, 0, 0, 0], None, fake) {
            Decrypted::Plain(text) => assert_eq!(text.as_str(), "plain"),
            _ => panic!("復号できない"),
        }
    }

    #[test]
    fn key_requires_dpapi_marker() {
        let state = |raw: &[u8]| {
            serde_json::json!({ "os_crypt": {
                "encrypted_key": base64::engine::general_purpose::STANDARD.encode(raw) } })
        };
        assert_eq!(protected_key(&state(b"DPAPIabc")), Some(b"abc".to_vec()));
        assert_eq!(protected_key(&state(b"abc")), None);
        assert_eq!(protected_key(&Value::Null), None);
    }

    #[test]
    fn reads_rows_from_copy_and_skips_blacklisted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Login Data");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE logins (origin_url TEXT, username_value TEXT, password_value BLOB, \
             date_created INTEGER, blacklisted_by_user INTEGER);
             INSERT INTO logins VALUES ('https://b.example.com', 'b', x'0102', 2, 0);
             INSERT INTO logins VALUES ('https://a.example.com', 'a', x'0304', 1, 0);
             INSERT INTO logins VALUES ('https://c.example.com', '', x'', 3, 1);",
        )
        .unwrap();
        drop(conn);
        let rows = with_db_copy(&path, read_rows).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].username, "a");
        assert_eq!(rows[1].password, vec![1, 2]);
    }
}
