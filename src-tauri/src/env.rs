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
    /// envファイルが属するgitリポジトリ（見つからなければ空）
    pub repo_path: String,
    /// リポジトリからの相対パス（見つからなければ空）
    pub repo_rel: String,
    /// PRを作成できるか（リポジトリが見つかり、originがある場合）
    pub pr_available: bool,
    /// PRを作成できない理由（作成できる場合は空）
    pub pr_reason: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DeployStatus {
    pub state: String,
    pub conclusion: String,
    pub url: String,
    pub created_at: String,
}

/// sopsの実行文脈: 作業フォルダと、そこからの相対パス。
/// リポジトリ内ならリポジトリ直下を作業フォルダにして相対パスで渡す
/// （.sops.yaml の path_regex 判定を従来どおりに保つため）。
struct SopsContext {
    cwd: String,
    rel: String,
    repo: Option<(String, String)>,
}

fn sops_context(file: &str) -> Result<SopsContext, String> {
    let file = file.trim();
    if file.is_empty() {
        return Err("envファイルが指定されていません".to_string());
    }
    if !Path::new(file).exists() {
        return Err(format!("envファイルが見つかりません: {file}"));
    }
    if let Some((repo, rel)) = git::repo_for_file(file) {
        return Ok(SopsContext {
            cwd: repo.clone(),
            rel: rel.clone(),
            repo: Some((repo, rel)),
        });
    }
    let parent = Path::new(file)
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let name = Path::new(file)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    if parent.is_empty() || name.is_empty() {
        return Err("envファイルは絶対パスで指定してください".to_string());
    }
    Ok(SopsContext {
        cwd: parent,
        rel: name,
        repo: None,
    })
}

/// フォルダ内から暗号化envファイル（*.sops.env）の候補を探す（相対パスで返す）
pub fn scan_env_files(dir: &str) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let root = Path::new(dir);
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

async fn run_sops(
    app: &tauri::AppHandle,
    s: &settings::Settings,
    ctx: &SopsContext,
    args: &[&str],
) -> Result<String, String> {
    let cmd = app
        .shell()
        .sidecar("sops")
        .map_err(|e| format!("sopsを起動できません: {e}"))?
        .env("SOPS_AGE_KEY_FILE", &s.age_key_path)
        .current_dir(&ctx.cwd)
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
    ctx: &SopsContext,
) -> Result<Vec<EnvVar>, String> {
    let text = run_sops(
        app,
        s,
        ctx,
        &[
            "decrypt",
            "--input-type",
            "dotenv",
            "--output-type",
            "dotenv",
            &ctx.rel,
        ],
    )
    .await?;
    Ok(parse_dotenv(&text))
}

#[tauri::command]
pub async fn env_load(app: tauri::AppHandle, file: String) -> Result<EnvLoadResult, String> {
    let s = settings::load(&app)?;
    let ctx = sops_context(&file)?;
    let vars = decrypt(&app, &s, &ctx).await?;
    let (branch, dirty, remote, repo_path, repo_rel, pr_available, pr_reason) =
        if let Some((repo, rel)) = &ctx.repo {
            let branch = git::run_git(repo, &["branch", "--show-current"])
                .unwrap_or_default()
                .trim()
                .to_string();
            let status = git::run_git(repo, &["status", "--porcelain"]).unwrap_or_default();
            let remote = git::run_git(repo, &["remote", "get-url", "origin"])
                .unwrap_or_default()
                .trim()
                .to_string();
            let (pr_available, pr_reason) = if remote.is_empty() {
                (
                    false,
                    "originリモートが無いためPRを作成できません".to_string(),
                )
            } else {
                (true, String::new())
            };
            (
                branch,
                !status.trim().is_empty(),
                remote,
                repo.clone(),
                rel.clone(),
                pr_available,
                pr_reason,
            )
        } else {
            (
                String::new(),
                false,
                String::new(),
                String::new(),
                String::new(),
                false,
                "gitリポジトリの中にないためPRを作成できません".to_string(),
            )
        };
    Ok(EnvLoadResult {
        vars,
        branch,
        dirty,
        remote,
        repo_path,
        repo_rel,
        pr_available,
        pr_reason,
    })
}

#[tauri::command]
pub async fn env_save(
    app: tauri::AppHandle,
    file: String,
    vars: Vec<EnvVar>,
) -> Result<Vec<String>, String> {
    let s = settings::load(&app)?;
    let ctx = sops_context(&file)?;
    let current = decrypt(&app, &s, &ctx).await?;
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
        let tmp_path = Path::new(&ctx.cwd).join(tmp_name);
        std::fs::write(&tmp_path, &text).map_err(|e| format!("一時ファイルを作成できません: {e}"))?;
        let enc = run_sops(
            &app,
            &s,
            &ctx,
            &[
                "encrypt",
                "--input-type",
                "dotenv",
                "--output-type",
                "dotenv",
                "--filename-override",
                &ctx.rel,
                tmp_name,
            ],
        )
        .await;
        let _ = std::fs::remove_file(&tmp_path);
        let enc = enc?;
        std::fs::write(&file, enc).map_err(|e| format!("暗号化ファイルを書けません: {e}"))?;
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
                run_sops(&app, &s, &ctx, &["set", &ctx.rel, &path, &json_val]).await?;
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
    let _s = settings::load(&app)?;
    let ctx = sops_context(&file)?;
    let Some((repo, rel)) = &ctx.repo else {
        return Err("gitリポジトリの中にないためPRを作成できません".to_string());
    };
    git::create_pr(repo, rel, &file, &title, &body).await
}

#[tauri::command]
pub async fn deploy_status(app: tauri::AppHandle, file: String) -> Result<DeployStatus, String> {
    let _s = settings::load(&app)?;
    let ctx = sops_context(&file)?;
    let Some((repo, _rel)) = &ctx.repo else {
        return Err("gitリポジトリの中にないためデプロイ状態を確認できません".to_string());
    };
    git::latest_deploy(repo).await
}

/// 指定フォルダ配下の暗号化envファイル候補（絶対パス）を返す
#[tauri::command]
pub fn env_scan_dir(dir: String) -> Result<Vec<String>, String> {
    let root = PathBuf::from(&dir);
    if !root.is_dir() {
        return Err(format!("フォルダが見つかりません: {dir}"));
    }
    Ok(scan_env_files(&dir)
        .into_iter()
        .map(|rel| {
            root.join(rel.replace('/', "\\"))
                .to_string_lossy()
                .to_string()
        })
        .collect())
}
