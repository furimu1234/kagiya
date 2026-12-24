//! Firefoxの保存済みログイン（logins.json）の読み取り。
//!
//! key4.dbの鍵をマスターパスワード（未設定なら空文字）から導いた鍵で取り出し、
//! それを使って各ログインを復号する。NSSの次の形式に対応する。
//! - 鍵の保護: PBES2（PBKDF2-HMAC-SHA256 + AES-256-CBC）、PBE-SHA1-3DES（旧形式）
//! - ログイン: AES-256-CBC、3DES-CBC

use super::{with_db_copy, BrowserProfile, Entry, LoadError, Loaded};
use base64::Engine;
use cbc::cipher::block_padding::Pkcs7;
use cbc::cipher::{BlockDecryptMut, KeyIvInit};
use hmac::{Hmac, Mac};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, Row};
use serde::Deserialize;
use sha1::{Digest, Sha1};
use sha2::Sha256;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

const TAG_INTEGER: u8 = 0x02;
const TAG_OCTETS: u8 = 0x04;
const TAG_OID: u8 = 0x06;
const TAG_SEQUENCE: u8 = 0x30;

const OID_PBE_SHA1_3DES: &[u8] = &[
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x0c, 0x05, 0x01, 0x03,
];
const OID_PBES2: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x05, 0x0d];
const OID_PBKDF2: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x05, 0x0c];
const OID_HMAC_SHA256: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x02, 0x09];
const OID_AES256_CBC: &[u8] = &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x01, 0x2a];
const OID_3DES_CBC: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x03, 0x07];

const PASSWORD_CHECK: &[u8] = b"password-check";
/// 壊れたファイルで長時間固まらないための上限
const MAX_ITERATIONS: u32 = 10_000_000;

type Secret = Zeroizing<Vec<u8>>;

pub fn data_dir() -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    let roaming = std::env::var_os("APPDATA")?;
    Some(PathBuf::from(roaming).join("Mozilla").join("Firefox").join("Profiles"))
}

pub fn profiles(base: &Path) -> Vec<BrowserProfile> {
    let Ok(dirs) = std::fs::read_dir(base) else {
        return Vec::new();
    };
    let mut found: Vec<BrowserProfile> = dirs
        .flatten()
        .filter(|dir| {
            let path = dir.path();
            path.join("logins.json").is_file() && path.join("key4.db").is_file()
        })
        .filter_map(|dir| {
            let id = dir.file_name().into_string().ok()?;
            // フォルダ名は「ランダム文字列.プロファイル名」
            let label = id.split_once('.').map_or(id.as_str(), |(_, name)| name).to_string();
            Some(BrowserProfile { id, label })
        })
        .collect();
    found.sort_by(|a, b| a.label.cmp(&b.label).then_with(|| a.id.cmp(&b.id)));
    found
}

/// 必要な範囲だけを扱うDER読み取り
struct Der<'a>(&'a [u8]);

impl<'a> Der<'a> {
    fn next(&mut self) -> Option<(u8, &'a [u8])> {
        let (&tag, rest) = self.0.split_first()?;
        let (&first, mut rest) = rest.split_first()?;
        let len = if first < 0x80 {
            usize::from(first)
        } else {
            let size = usize::from(first & 0x7f);
            if size == 0 || size > 3 || rest.len() < size {
                return None;
            }
            let (digits, tail) = rest.split_at(size);
            rest = tail;
            digits.iter().fold(0, |n, &b| (n << 8) | usize::from(b))
        };
        if rest.len() < len {
            return None;
        }
        let (value, tail) = rest.split_at(len);
        self.0 = tail;
        Some((tag, value))
    }

    fn expect(&mut self, tag: u8) -> Option<&'a [u8]> {
        self.next().filter(|(t, _)| *t == tag).map(|(_, value)| value)
    }

    fn sequence(&mut self) -> Option<Der<'a>> {
        self.expect(TAG_SEQUENCE).map(Der)
    }

    fn iterations(&mut self) -> Option<u32> {
        let digits = self.expect(TAG_INTEGER)?;
        if digits.len() > 4 {
            return None;
        }
        let n = digits.iter().fold(0u32, |n, &b| (n << 8) | u32::from(b));
        (1..=MAX_ITERATIONS).contains(&n).then_some(n)
    }
}

#[derive(Clone, Copy)]
enum Cipher {
    Aes256,
    TripleDes,
}

impl Cipher {
    fn from_oid(oid: &[u8]) -> Option<Self> {
        match oid {
            OID_AES256_CBC => Some(Self::Aes256),
            OID_3DES_CBC => Some(Self::TripleDes),
            _ => None,
        }
    }

    fn key_len(self) -> usize {
        match self {
            Self::Aes256 => 32,
            Self::TripleDes => 24,
        }
    }

    /// 鍵が違うときはパディングが壊れてNoneになる
    fn decrypt(self, key: &[u8], iv: &[u8], data: &[u8]) -> Option<Secret> {
        let mut buf = Zeroizing::new(data.to_vec());
        let len = match self {
            Self::Aes256 => cbc::Decryptor::<aes::Aes256>::new_from_slices(key, iv)
                .ok()?
                .decrypt_padded_mut::<Pkcs7>(&mut buf)
                .ok()?
                .len(),
            Self::TripleDes => cbc::Decryptor::<des::TdesEde3>::new_from_slices(key, iv)
                .ok()?
                .decrypt_padded_mut::<Pkcs7>(&mut buf)
                .ok()?
                .len(),
        };
        Some(Zeroizing::new(buf[..len].to_vec()))
    }
}

fn hmac_sha1(key: &[u8], parts: &[&[u8]]) -> Option<Secret> {
    let mut mac = Hmac::<Sha1>::new_from_slice(key).ok()?;
    for part in parts {
        mac.update(part);
    }
    Some(Zeroizing::new(mac.finalize().into_bytes().to_vec()))
}

/// 旧形式の鍵導出。鍵24バイトに続けてIV8バイトを返す
fn derive_3des(hashed_password: &[u8], salt: &[u8]) -> Option<Secret> {
    let mut padded = salt.to_vec();
    padded.resize(salt.len().max(20), 0);
    let chained = Zeroizing::new(
        Sha1::new()
            .chain_update(hashed_password)
            .chain_update(salt)
            .finalize()
            .to_vec(),
    );
    let first = hmac_sha1(&chained, &[&padded, salt])?;
    let middle = hmac_sha1(&chained, &[&padded])?;
    let second = hmac_sha1(&chained, &[&middle, salt])?;
    let mut out = Zeroizing::new(Vec::with_capacity(40));
    out.extend_from_slice(&first);
    out.extend_from_slice(&second);
    Some(out)
}

struct Sealed {
    cipher: Cipher,
    key: Secret,
    iv: Vec<u8>,
    data: Vec<u8>,
}

/// パスワードで保護された値を解析し、鍵とIVを導く。未対応の形式はNone
fn parse_sealed(der: &[u8], hashed_password: &[u8]) -> Option<Sealed> {
    let mut outer = Der(der).sequence()?;
    let mut algorithm = outer.sequence()?;
    let data = outer.expect(TAG_OCTETS)?.to_vec();
    let oid = algorithm.expect(TAG_OID)?;
    let mut params = algorithm.sequence()?;

    if oid == OID_PBE_SHA1_3DES {
        let salt = params.expect(TAG_OCTETS)?;
        let derived = derive_3des(hashed_password, salt)?;
        return Some(Sealed {
            cipher: Cipher::TripleDes,
            key: Zeroizing::new(derived[..24].to_vec()),
            iv: derived[32..40].to_vec(),
            data,
        });
    }
    if oid != OID_PBES2 {
        return None;
    }

    let mut kdf = params.sequence()?;
    if kdf.expect(TAG_OID)? != OID_PBKDF2 {
        return None;
    }
    let mut kdf_params = kdf.sequence()?;
    let salt = kdf_params.expect(TAG_OCTETS)?;
    let iterations = kdf_params.iterations()?;
    // 鍵長（省略可）の後にHMACの種類が続く
    let mut sha256 = false;
    while let Some((tag, value)) = kdf_params.next() {
        if tag == TAG_SEQUENCE {
            sha256 = Der(value).expect(TAG_OID)? == OID_HMAC_SHA256;
        }
    }
    if !sha256 {
        return None;
    }

    let mut encryption = params.sequence()?;
    if encryption.expect(TAG_OID)? != OID_AES256_CBC {
        return None;
    }
    let raw_iv = encryption.expect(TAG_OCTETS)?;
    // NSSは14バイトの値を、DERの見出し（04 0e）込みの16バイトでIVとして使う
    let iv = if raw_iv.len() == 14 {
        [&[TAG_OCTETS, 14][..], raw_iv].concat()
    } else {
        raw_iv.to_vec()
    };
    let mut key = Zeroizing::new(vec![0u8; 32]);
    pbkdf2::pbkdf2_hmac::<Sha256>(hashed_password, salt, iterations, &mut key);
    Some(Sealed {
        cipher: Cipher::Aes256,
        key,
        iv,
        data,
    })
}

struct LoginKey {
    id: Vec<u8>,
    value: Secret,
}

struct KeyDb {
    global_salt: Vec<u8>,
    check: Vec<u8>,
    /// （保護された鍵、鍵のid）
    keys: Vec<(Vec<u8>, Vec<u8>)>,
}

fn blob(row: &Row<'_>, index: usize) -> rusqlite::Result<Vec<u8>> {
    Ok(match row.get_ref(index)? {
        ValueRef::Text(b) | ValueRef::Blob(b) => b.to_vec(),
        _ => Vec::new(),
    })
}

fn read_key_db(conn: &Connection) -> Result<KeyDb, String> {
    let error = |e: rusqlite::Error| format!("Firefoxの鍵データを読めません: {e}");
    let (global_salt, check) = conn
        .query_row(
            "SELECT item1, item2 FROM metaData WHERE id = 'password'",
            [],
            |row| Ok((blob(row, 0)?, blob(row, 1)?)),
        )
        .map_err(error)?;
    let mut stmt = conn
        .prepare("SELECT a11, a102 FROM nssPrivate")
        .map_err(error)?;
    let keys = stmt
        .query_map([], |row| Ok((blob(row, 0)?, blob(row, 1)?)))
        .map_err(error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(error)?;
    Ok(KeyDb {
        global_salt,
        check,
        keys,
    })
}

fn unlock_keys(db: &KeyDb, master_password: &str) -> Result<Vec<LoginKey>, LoadError> {
    let unsupported =
        || LoadError::Message("この形式のFirefoxデータは読めません。CSVで取り込んでください".to_string());
    let hashed = Zeroizing::new(
        Sha1::new()
            .chain_update(&db.global_salt)
            .chain_update(master_password.as_bytes())
            .finalize()
            .to_vec(),
    );
    let open = |sealed: &Sealed| sealed.cipher.decrypt(&sealed.key, &sealed.iv, &sealed.data);

    let check = parse_sealed(&db.check, &hashed).ok_or_else(unsupported)?;
    if open(&check).map_or(true, |plain| plain.as_slice() != PASSWORD_CHECK) {
        return Err(LoadError::MasterPassword);
    }
    let keys: Vec<LoginKey> = db
        .keys
        .iter()
        .filter_map(|(sealed, id)| {
            let value = open(&parse_sealed(sealed, &hashed)?)?;
            Some(LoginKey {
                id: id.clone(),
                value,
            })
        })
        .collect();
    if keys.is_empty() {
        return Err(unsupported());
    }
    Ok(keys)
}

fn decrypt_field(encoded: &str, keys: &[LoginKey]) -> Option<Zeroizing<String>> {
    let der = base64::engine::general_purpose::STANDARD.decode(encoded).ok()?;
    let mut outer = Der(&der).sequence()?;
    let key_id = outer.expect(TAG_OCTETS)?;
    let mut algorithm = outer.sequence()?;
    let cipher = Cipher::from_oid(algorithm.expect(TAG_OID)?)?;
    let iv = algorithm.expect(TAG_OCTETS)?;
    let data = outer.expect(TAG_OCTETS)?;
    // 3DESからAESへの移行後は、同じidで長さの違う鍵が並ぶことがある
    keys.iter()
        .filter(|key| key.id == key_id && key.value.len() == cipher.key_len())
        .find_map(|key| {
            let plain = cipher.decrypt(&key.value, iv, data)?;
            let text = std::str::from_utf8(&plain).ok()?;
            Some(Zeroizing::new(text.to_string()))
        })
}

#[derive(Deserialize)]
struct LoginsFile {
    #[serde(default)]
    logins: Vec<LoginRow>,
}

/// 削除の記録だけが残った行では、暗号化された値が無い
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginRow {
    hostname: Option<String>,
    encrypted_username: Option<String>,
    encrypted_password: Option<String>,
    time_password_changed: Option<f64>,
}

fn decrypt_logins(mut file: LoginsFile, keys: &[LoginKey]) -> Loaded {
    file.logins.sort_by(|a, b| {
        let time = |row: &LoginRow| row.time_password_changed.unwrap_or(0.0);
        time(a).total_cmp(&time(b))
    });
    let mut loaded = Loaded::default();
    for row in &file.logins {
        let (Some(host), Some(username), Some(password)) =
            (&row.hostname, &row.encrypted_username, &row.encrypted_password)
        else {
            continue;
        };
        match (decrypt_field(username, keys), decrypt_field(password, keys)) {
            (Some(username), Some(password)) => loaded
                .entries
                .extend(Entry::new(host, &username, password, "", "")),
            _ => loaded.unreadable += 1,
        }
    }
    loaded
}

pub fn load(profile: &Path, master_password: &str) -> Result<Loaded, LoadError> {
    let db = with_db_copy(&profile.join("key4.db"), read_key_db)?;
    let text = std::fs::read_to_string(profile.join("logins.json"))
        .map_err(|e| format!("Firefoxの保存データを読めません: {e}"))?;
    let file: LoginsFile = serde_json::from_str(&text)
        .map_err(|_| "Firefoxの保存データの形式に対応していません".to_string())?;
    // ログインが無いと鍵も作られていないことがある
    if file.logins.is_empty() {
        return Ok(Loaded::default());
    }
    let keys = unlock_keys(&db, master_password)?;
    Ok(decrypt_logins(file, &keys))
}

#[cfg(test)]
mod tests {
    use super::*;
    use cbc::cipher::BlockEncryptMut;

    const GLOBAL_SALT: &[u8] = b"test-global-salt-000";
    const KEY_ID: &[u8] = &[0xf8, 0, 0, 1];

    fn tlv(tag: u8, value: &[u8]) -> Vec<u8> {
        let mut out = vec![tag];
        if value.len() < 0x80 {
            out.push(value.len() as u8);
        } else {
            out.push(0x82);
            out.extend((value.len() as u16).to_be_bytes());
        }
        out.extend(value);
        out
    }

    fn seq(parts: &[Vec<u8>]) -> Vec<u8> {
        tlv(TAG_SEQUENCE, &parts.concat())
    }

    fn encrypt(cipher: Cipher, key: &[u8], iv: &[u8], plain: &[u8]) -> Vec<u8> {
        let mut buf = plain.to_vec();
        buf.resize(plain.len() + 16, 0);
        match cipher {
            Cipher::Aes256 => cbc::Encryptor::<aes::Aes256>::new_from_slices(key, iv)
                .unwrap()
                .encrypt_padded_mut::<Pkcs7>(&mut buf, plain.len())
                .unwrap()
                .to_vec(),
            Cipher::TripleDes => cbc::Encryptor::<des::TdesEde3>::new_from_slices(key, iv)
                .unwrap()
                .encrypt_padded_mut::<Pkcs7>(&mut buf, plain.len())
                .unwrap()
                .to_vec(),
        }
    }

    fn hashed(password: &str) -> Vec<u8> {
        Sha1::new()
            .chain_update(GLOBAL_SALT)
            .chain_update(password.as_bytes())
            .finalize()
            .to_vec()
    }

    fn seal(password: &str, plain: &[u8], modern: bool) -> Vec<u8> {
        let salt = [7u8; 20];
        let algorithm = if modern {
            seq(&[
                tlv(TAG_OID, OID_PBES2),
                seq(&[
                    seq(&[
                        tlv(TAG_OID, OID_PBKDF2),
                        seq(&[
                            tlv(TAG_OCTETS, &salt),
                            tlv(TAG_INTEGER, &[10]),
                            tlv(TAG_INTEGER, &[32]),
                            seq(&[tlv(TAG_OID, OID_HMAC_SHA256)]),
                        ]),
                    ]),
                    seq(&[tlv(TAG_OID, OID_AES256_CBC), tlv(TAG_OCTETS, &[9; 14])]),
                ]),
            ])
        } else {
            seq(&[
                tlv(TAG_OID, OID_PBE_SHA1_3DES),
                seq(&[tlv(TAG_OCTETS, &salt), tlv(TAG_INTEGER, &[1])]),
            ])
        };
        let empty = seq(&[algorithm.clone(), tlv(TAG_OCTETS, &[])]);
        let params = parse_sealed(&empty, &hashed(password)).unwrap();
        let data = encrypt(params.cipher, &params.key, &params.iv, plain);
        seq(&[algorithm, tlv(TAG_OCTETS, &data)])
    }

    fn field(cipher: Cipher, key: &[u8], plain: &str) -> String {
        let (oid, iv) = match cipher {
            Cipher::Aes256 => (OID_AES256_CBC, vec![3u8; 16]),
            Cipher::TripleDes => (OID_3DES_CBC, vec![3u8; 8]),
        };
        let der = seq(&[
            tlv(TAG_OCTETS, KEY_ID),
            seq(&[tlv(TAG_OID, oid), tlv(TAG_OCTETS, &iv)]),
            tlv(TAG_OCTETS, &encrypt(cipher, key, &iv, plain.as_bytes())),
        ]);
        base64::engine::general_purpose::STANDARD.encode(der)
    }

    /// 架空のプロファイルを一時フォルダに作る
    fn profile(password: &str, modern: bool) -> tempfile::TempDir {
        let des_key: Vec<u8> = (1..=24).collect();
        let aes_key: Vec<u8> = (1..=32).collect();
        let dir = tempfile::tempdir().unwrap();
        let conn = Connection::open(dir.path().join("key4.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE metaData (id TEXT PRIMARY KEY, item1, item2);
             CREATE TABLE nssPrivate (id INTEGER PRIMARY KEY, a11, a102);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO metaData VALUES ('password', ?1, ?2)",
            rusqlite::params![GLOBAL_SALT, seal(password, PASSWORD_CHECK, modern)],
        )
        .unwrap();
        for key in [&des_key, &aes_key] {
            conn.execute(
                "INSERT INTO nssPrivate (a11, a102) VALUES (?1, ?2)",
                rusqlite::params![seal(password, key, modern), KEY_ID],
            )
            .unwrap();
        }
        let login = |host: &str, cipher: Cipher, key: &[u8], pass: &str| {
            serde_json::json!({
                "hostname": host,
                "encryptedUsername": field(cipher, key, "user@example.com"),
                "encryptedPassword": field(cipher, key, pass),
                "timePasswordChanged": 1700000000000u64
            })
        };
        let logins = serde_json::json!({ "logins": [
            login("https://old.example.com", Cipher::TripleDes, &des_key, "旧パスワード"),
            login("https://new.example.com", Cipher::Aes256, &aes_key, "new-password"),
            { "guid": "{deleted}", "deleted": true },
            { "hostname": "https://broken.example.com",
              "encryptedUsername": "AAAA", "encryptedPassword": "AAAA" }
        ] });
        std::fs::write(dir.path().join("logins.json"), logins.to_string()).unwrap();
        dir
    }

    fn assert_loaded(loaded: Result<Loaded, LoadError>) {
        let Ok(loaded) = loaded else {
            panic!("読み取れない");
        };
        assert_eq!(loaded.unreadable, 1);
        let mut found: Vec<_> = loaded
            .entries
            .iter()
            .map(|e| (e.url.as_str(), e.username.as_str(), e.password.as_str()))
            .collect();
        found.sort();
        assert_eq!(
            found,
            [
                ("https://new.example.com", "user@example.com", "new-password"),
                ("https://old.example.com", "user@example.com", "旧パスワード"),
            ]
        );
    }

    #[test]
    fn loads_without_master_password() {
        for modern in [true, false] {
            assert_loaded(load(profile("", modern).path(), ""));
        }
    }

    #[test]
    fn asks_for_master_password_until_it_matches() {
        for modern in [true, false] {
            let dir = profile("test-master", modern);
            for wrong in ["", "wrong"] {
                assert!(matches!(
                    load(dir.path(), wrong),
                    Err(LoadError::MasterPassword)
                ));
            }
            assert_loaded(load(dir.path(), "test-master"));
        }
    }

    #[test]
    fn truncated_der_does_not_panic() {
        let sealed = seal("", PASSWORD_CHECK, true);
        for len in 0..sealed.len() {
            assert!(parse_sealed(&sealed[..len], &hashed("")).is_none());
        }
        assert!(Der(&[0x30, 0x84, 0xff, 0xff, 0xff, 0xff]).next().is_none());
    }
}
