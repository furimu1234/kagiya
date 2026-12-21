use crate::git;
use crate::settings;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri_plugin_shell::ShellExt;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvVar {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct EnvLoadResult {
    pub vars: Vec<EnvVar>,
    pub branch: String,
    pub dirty: bool,
    pub remote: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DeployStatus {
    pub state: String,
    pub conclusion: String,
    pub url: String,
    pub created_at: String,
}

fn env_file_path(s: &settings::Settings, file: &str) -> PathBuf {
    Path::new(&s.repo_path).join(file)
}

/// 操作対象のenvファイル（リポジトリ相対パス）を検証して正規化する
fn resolve_env_file(file: &str) -> Result<String, String> {
    let f = file.trim().replace('\\', "/");
    if f.is_empty() {
        return Err("envファイルが指定されていません".to_string());
    }
    if f.starts_with('/') || f.contains(':') {
        return Err("envファイルはリポジトリからの相対パスで指定してください".to_string());
    }
    if f.split('/').any(|c| c == ".." || c.is_empty()) {
        return Err("envファイルのパスが不正です".to_string());
    }
    Ok(f)
}

/// リポジトリ内から暗号化envファイル（*.sops.env）の候補を探す
pub fn scan_env_files(repo: &str) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let root = Path::new(repo);
    let skip = [".git", "node_modules", "target", ".next", "dist"];
    let is_env = |name: &str| name.ends_with(".sops.env");
    if let Ok(entries) = std::fs::read_dir(root) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let path = e.path();
            if path.is_file() && is_env(&name) {
                found.push(name);
            } else if path.is_dir()
                && !skip.contains(&name.as_str())
                && !name.starts_with(".kagiya-worktree")
            {
                if let Ok(sub) = std::fs::read_dir(&path) {
                    for se in sub.flatten() {
                        let sname = se.file_name().to_string_lossy().to_string();
                        if se.path().is_file() && is_env(&sname) {
                            found.push(format!("{name}/{sname}"));
                        }
                    }
                }
            }
        }
    }
    found.sort();
    found.dedup();
    found
}

#[tauri::command]
pub fn env_list_files(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let s = settings::load(&app)?;
    if s.repo_path.is_empty() {
        return Err("リポジトリの場所が未設定です".to_string());
    }
    Ok(scan_env_files(&s.repo_path))
}

async fn run_sops(
    app: &tauri::AppHandle,
    s: &settings::Settings,
    args: &[&str],
) -> Result<String, String> {
    let cmd = app
        .shell()
        .sidecar("sops")
        .map_err(|e| format!("sopsを起動できません: {e}"))?
        .env("SOPS_AGE_KEY_FILE", &s.age_key_path)
        .current_dir(&s.repo_path)
        .args(args);
    let out = cmd
        .output()
        .await
        .map_err(|e| format!("sopsの実行に失敗: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    } else {
        Err(format!(
            "sopsエラー: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

fn parse_dotenv(text: &str) -> Vec<EnvVar> {
    let mut vars = Vec::new();
    for line in text.lines() {
        let line = line.trim_end();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            let k = k.trim().to_string();
            if k.is_empty() {
                continue;
            }
            vars.push(EnvVar {
                name: k,
                value: unquote(v.trim()),
            });
        }
    }
    vars
}

fn unquote(v: &str) -> String {
    if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
        let inner = &v[1..v.len() - 1];
        let mut out = String::new();
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('r') => out.push('\r'),
                    Some('t') => out.push('\t'),
                    Some(other) => out.push(other),
                    None => out.push('\\'),
                }
            } else {
                out.push(c);
            }
        }
        out
    } else if v.len() >= 2 && v.starts_with('\'') && v.ends_with('\'') {
        v[1..v.len() - 1].to_string()
    } else {
        v.to_string()
    }
}

async fn decrypt(
    app: &tauri::AppHandle,
    s: &settings::Settings,
    file: &str,
) -> Result<Vec<EnvVar>, String> {
    let text = run_sops(
        app,
        s,
        &[
            "decrypt",
            "--input-type",
            "dotenv",
            "--output-type",
            "dotenv",
            file,
        ],
    )
    .await?;
    Ok(parse_dotenv(&text))
}

#[tauri::command]
pub async fn env_load(app: tauri::AppHandle, file: String) -> Result<EnvLoadResult, String> {
    let s = settings::load(&app)?;
    if s.repo_path.is_empty() {
        return Err("リポジトリの場所が未設定です".to_string());
    }
    let file = resolve_env_file(&file)?;
    let vars = decrypt(&app, &s, &file).await?;
    let branch = git::run_git(&s.repo_path, &["branch", "--show-current"])
        .unwrap_or_default()
        .trim()
        .to_string();
    let status = git::run_git(&s.repo_path, &["status", "--porcelain"]).unwrap_or_default();
    let remote = git::run_git(&s.repo_path, &["remote", "get-url", "origin"])
        .unwrap_or_default()
        .trim()
        .to_string();
    Ok(EnvLoadResult {
        vars,
        branch,
        dirty: !status.trim().is_empty(),
        remote,
    })
}

#[tauri::command]
pub async fn env_save(
    app: tauri::AppHandle,
    file: String,
    vars: Vec<EnvVar>,
) -> Result<Vec<String>, String> {
    let s = settings::load(&app)?;
    let file = resolve_env_file(&file)?;
    let current = decrypt(&app, &s, &file).await?;
    let current_map: HashMap<&str, &str> = current
        .iter()
        .map(|v| (v.name.as_str(), v.value.as_str()))
        .collect();
    let new_map: HashMap<&str, &str> =
        vars.iter().map(|v| (v.name.as_str(), v.value.as_str())).collect();

    let mut changed: Vec<String> = Vec::new();
    let has_deletion = current.iter().any(|v| !new_map.contains_key(v.name.as_str()));

    if has_deletion {
        // 削除がある場合は全体を再暗号化する
        let mut text = String::new();
        for v in &vars {
            text.push_str(&format!("{}={}\n", v.name, quote_value(&v.value)));
        }
        let tmp_name = ".kagiya-tmp.env";
        let tmp_path = Path::new(&s.repo_path).join(tmp_name);
        std::fs::write(&tmp_path, &text).map_err(|e| format!("一時ファイルを作成できません: {e}"))?;
        let enc = run_sops(
            &app,
            &s,
            &[
                "encrypt",
                "--input-type",
                "dotenv",
                "--output-type",
                "dotenv",
                "--filename-override",
                &file,
                tmp_name,
            ],
        )
        .await;
        let _ = std::fs::remove_file(&tmp_path);
        let enc = enc?;
        std::fs::write(env_file_path(&s, &file), enc)
            .map_err(|e| format!("暗号化ファイルを書けません: {e}"))?;
        for v in &vars {
            if current_map.get(v.name.as_str()) != Some(&v.value.as_str()) {
                changed.push(v.name.clone());
            }
        }
        for v in &current {
            if !new_map.contains_key(v.name.as_str()) {
                changed.push(format!("{}(削除)", v.name));
            }
        }
    } else {
        for v in &vars {
            if current_map.get(v.name.as_str()) != Some(&v.value.as_str()) {
                let json_val = serde_json::to_string(&v.value)
                    .map_err(|e| format!("値を変換できません: {e}"))?;
                let path = format!("[\"{}\"]", v.name);
                run_sops(&app, &s, &["set", &file, &path, &json_val]).await?;
                changed.push(v.name.clone());
            }
        }
    }
    Ok(changed)
}

fn quote_value(v: &str) -> String {
    if v.chars()
        .all(|c| c.is_ascii_alphanumeric() || "-._/:@%+=,".contains(c))
        && !v.is_empty()
    {
        v.to_string()
    } else {
        let escaped = v
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('\n', "\\n")
            .replace('\r', "\\r");
        format!("\"{escaped}\"")
    }
}

#[tauri::command]
pub async fn env_create_pr(
    app: tauri::AppHandle,
    file: String,
    title: String,
    body: String,
) -> Result<String, String> {
    let s = settings::load(&app)?;
    let file = resolve_env_file(&file)?;
    git::create_pr(&s, &file, &title, &body).await
}

#[tauri::command]
pub async fn deploy_status(app: tauri::AppHandle) -> Result<DeployStatus, String> {
    let s = settings::load(&app)?;
    git::latest_deploy(&s).await
}
