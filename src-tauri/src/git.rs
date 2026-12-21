use crate::env::DeployStatus;
use crate::settings::{self, Settings};
use serde_json::json;
use std::process::Command;

pub fn run_git(repo: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .output()
        .map_err(|e| format!("gitを起動できません: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    } else {
        Err(format!(
            "gitエラー: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

pub fn parse_owner_repo(remote: &str) -> Result<(String, String), String> {
    let r = remote.trim().trim_end_matches(".git");
    let path = if let Some(idx) = r.rfind("github.com") {
        r[idx + "github.com".len()..]
            .trim_start_matches([':', '/'])
            .to_string()
    } else {
        r.to_string()
    };
    let mut parts = path.split('/');
    let owner = parts.next().unwrap_or("").to_string();
    let repo = parts.next().unwrap_or("").to_string();
    if owner.is_empty() || repo.is_empty() {
        return Err(format!("リモートからowner/repoを特定できません: {remote}"));
    }
    Ok((owner, repo))
}

fn github_client() -> Result<reqwest::Client, String> {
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

pub async fn create_pr(s: &Settings, title: &str, body: &str) -> Result<String, String> {
    let status = run_git(&s.repo_path, &["status", "--porcelain", "--", &s.env_file])?;
    if status.trim().is_empty() {
        return Err("暗号化envに変更がありません。先に保存してください".to_string());
    }
    let now = chrono_like_stamp();
    let branch = format!("kagiya/env-{now}");
    run_git(&s.repo_path, &["checkout", "-b", &branch])?;
    let result = (|| -> Result<(), String> {
        run_git(&s.repo_path, &["add", &s.env_file])?;
        run_git(
            &s.repo_path,
            &["commit", "-m", "chore(secrets): envを更新（kagiya）"],
        )?;
        run_git(&s.repo_path, &["push", "-u", "origin", &branch])?;
        Ok(())
    })();
    if let Err(e) = result {
        let _ = run_git(&s.repo_path, &["checkout", "main"]);
        return Err(e);
    }

    let remote = run_git(&s.repo_path, &["remote", "get-url", "origin"])?;
    let (owner, repo) = parse_owner_repo(&remote)?;
    let client = github_client()?;
    let resp = client
        .post(format!(
            "https://api.github.com/repos/{owner}/{repo}/pulls"
        ))
        .json(&json!({
            "title": title,
            "body": body,
            "head": branch,
            "base": "main"
        }))
        .send()
        .await
        .map_err(|e| format!("GitHub APIに接続できません: {e}"))?;
    let status = resp.status();
    let v: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("GitHub APIの応答を読めません: {e}"))?;
    let _ = run_git(&s.repo_path, &["checkout", "main"]);
    if !status.is_success() {
        return Err(format!(
            "PR作成に失敗しました（{status}）: {}",
            v.get("message").and_then(|m| m.as_str()).unwrap_or("")
        ));
    }
    v.get("html_url")
        .and_then(|u| u.as_str())
        .map(|u| u.to_string())
        .ok_or_else(|| "PRのURLを取得できません".to_string())
}

pub async fn latest_deploy(s: &Settings) -> Result<DeployStatus, String> {
    let remote = run_git(&s.repo_path, &["remote", "get-url", "origin"])?;
    let (owner, repo) = parse_owner_repo(&remote)?;
    let client = github_client()?;
    let v: serde_json::Value = client
        .get(format!(
            "https://api.github.com/repos/{owner}/{repo}/actions/runs?branch=main&per_page=1"
        ))
        .send()
        .await
        .map_err(|e| format!("GitHub APIに接続できません: {e}"))?
        .json()
        .await
        .map_err(|e| format!("GitHub APIの応答を読めません: {e}"))?;
    let run = v
        .get("workflow_runs")
        .and_then(|r| r.get(0))
        .ok_or_else(|| "デプロイの実行記録がありません".to_string())?;
    Ok(DeployStatus {
        state: run
            .get("status")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        conclusion: run
            .get("conclusion")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        url: run
            .get("html_url")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        created_at: run
            .get("created_at")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
    })
}

fn chrono_like_stamp() -> String {
    // 依存を増やさず、UNIX時刻から一意な枝名を作る
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}
