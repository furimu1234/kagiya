use crate::settings;
use serde::Serialize;
use serde_json::json;
use ssh_key::{HashAlg, PublicKey};

#[derive(Debug, Clone, Serialize)]
pub struct GithubKey {
    pub id: i64,
    pub title: String,
    pub key: String,
    pub fingerprint: String,
}

fn client() -> Result<reqwest::Client, String> {
    let token = settings::github_token()?;
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        reqwest::header::AUTHORIZATION,
        format!("Bearer {token}")
            .parse()
            .map_err(|_| "トークンの形式が不正です".to_string())?,
    );
    headers.insert(
        reqwest::header::ACCEPT,
        "application/vnd.github+json".parse().unwrap(),
    );
    headers.insert(reqwest::header::USER_AGENT, "kagiya".parse().unwrap());
    reqwest::Client::builder()
        .default_headers(headers)
        .build()
        .map_err(|e| format!("HTTPクライアントを作成できません: {e}"))
}

fn fingerprint_of(key_text: &str) -> String {
    PublicKey::from_openssh(key_text.trim())
        .map(|pk| pk.fingerprint(HashAlg::Sha256).to_string())
        .unwrap_or_default()
}

fn to_github_key(v: &serde_json::Value) -> GithubKey {
    let key = v.get("key").and_then(|k| k.as_str()).unwrap_or("").to_string();
    GithubKey {
        id: v.get("id").and_then(|i| i.as_i64()).unwrap_or(0),
        title: v
            .get("title")
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .to_string(),
        fingerprint: fingerprint_of(&key),
        key,
    }
}

#[tauri::command]
pub async fn github_list_keys() -> Result<Vec<GithubKey>, String> {
    let v: serde_json::Value = client()?
        .get("https://api.github.com/user/keys?per_page=100")
        .send()
        .await
        .map_err(|e| format!("GitHub APIに接続できません: {e}"))?
        .json()
        .await
        .map_err(|e| format!("GitHub APIの応答を読めません: {e}"))?;
    let arr = v
        .as_array()
        .ok_or_else(|| "GitHub APIの応答形式が不正です".to_string())?;
    Ok(arr.iter().map(to_github_key).collect())
}

#[tauri::command]
pub async fn github_register_key(
    title: String,
    public_key: String,
) -> Result<GithubKey, String> {
    let resp = client()?
        .post("https://api.github.com/user/keys")
        .json(&json!({ "title": title, "key": public_key }))
        .send()
        .await
        .map_err(|e| format!("GitHub APIに接続できません: {e}"))?;
    let status = resp.status();
    let v: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("GitHub APIの応答を読めません: {e}"))?;
    if !status.is_success() {
        return Err(format!(
            "登録に失敗しました（{status}）: {}",
            v.get("message").and_then(|m| m.as_str()).unwrap_or("")
        ));
    }
    Ok(to_github_key(&v))
}

#[tauri::command]
pub async fn github_delete_key(id: i64) -> Result<(), String> {
    let resp = client()?
        .delete(format!("https://api.github.com/user/keys/{id}"))
        .send()
        .await
        .map_err(|e| format!("GitHub APIに接続できません: {e}"))?;
    if resp.status().is_success() {
        Ok(())
    } else {
        Err(format!("削除に失敗しました（{}）", resp.status()))
    }
}
