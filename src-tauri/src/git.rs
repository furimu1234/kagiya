use crate::env::DeployStatus;
use crate::settings;
use crate::wsl;
use serde_json::json;
use std::path::Path;
use std::process::Command;

pub fn run_git(repo: &str, args: &[&str]) -> Result<String, String> {
    let mut cmd = if let Some(w) = wsl::parse_wsl_unc(repo) {
        // リポジトリが WSL 内にある場合は WSL の git を使う（鍵や ssh config も WSL 側で揃う）
        let mut c = Command::new("wsl.exe");
        c.args(["-d", &w.distro, "--", "git", "-C", &w.linux]);
        c.args(args);
        c
    } else {
        let mut c = Command::new("git");
        c.arg("-C").arg(repo).args(args);
        c
    };
    wsl::no_window(&mut cmd);
    let out = cmd.output().map_err(|e| {
        format!(
            "gitを起動できません（Windowsにgitが無い場合は、envファイルをWSLのパスで登録してください）: {e}"
        )
    })?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    } else {
        Err(format!(
            "gitエラー: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

/// envファイル（絶対パス）が属するgitリポジトリを探す。
/// 見つかれば (リポジトリのパス, リポジトリからの相対パス) を返す。
/// リポジトリのパスは入力と同じ形式（WSL UNCパスならUNC）で返す。
pub fn repo_for_file(file: &str) -> Option<(String, String)> {
    let parent = Path::new(file).parent()?.to_string_lossy().to_string();
    if parent.is_empty() {
        return None;
    }
    let toplevel = run_git(&parent, &["rev-parse", "--show-toplevel"])
        .ok()?
        .trim()
        .to_string();
    if toplevel.is_empty() {
        return None;
    }
    if let Some(w) = wsl::parse_wsl_unc(file) {
        // toplevel は WSL 内のLinuxパス。相対パスを計算してUNCへ戻す
        let rel = w.linux.strip_prefix(&toplevel)?.trim_start_matches('/');
        if rel.is_empty() {
            return None;
        }
        Some((wsl::unc_for(&w.distro, &toplevel), rel.to_string()))
    } else {
        let norm = |p: &str| p.replace('\\', "/").trim_end_matches('/').to_string();
        let file_norm = norm(file);
        let top_norm = norm(&toplevel);
        // Windowsのパスは大文字小文字を区別しない
        if file_norm.len() > top_norm.len()
            && file_norm[..top_norm.len()].eq_ignore_ascii_case(&top_norm)
            && file_norm.as_bytes()[top_norm.len()] == b'/'
        {
            let rel = file_norm[top_norm.len() + 1..].to_string();
            Some((toplevel, rel))
        } else {
            None
        }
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

/// envファイルの変更をPRにする。repo はリポジトリのパス、rel はリポジトリ相対パス、
/// abs_file は手元のenvファイル（絶対パス）。
pub async fn create_pr(
    repo: &str,
    rel: &str,
    abs_file: &str,
    title: &str,
    body: &str,
) -> Result<String, String> {
    let status = run_git(repo, &["status", "--porcelain", "--", rel])?;
    if status.trim().is_empty() {
        return Err("暗号化envに変更がありません。先に保存してください".to_string());
    }

    // 利用中のブランチや作業ツリーには触れず、origin/main から作った一時 worktree でコミットする
    run_git(repo, &["fetch", "origin", "main"])
        .map_err(|e| format!("origin/mainを取得できません: {e}"))?;
    let stamp = chrono_like_stamp();
    let branch = format!("kagiya/env-{stamp}");
    let wt_rel = format!(".kagiya-worktree-{stamp}");
    run_git(
        repo,
        &["worktree", "add", "-b", &branch, &wt_rel, "origin/main"],
    )?;

    let wt_repo = format!("{}/{}", repo.trim_end_matches(['\\', '/']), wt_rel);
    let commit_msg = format!("chore(secrets): {rel}を更新（kagiya）");
    let result = (|| -> Result<(), String> {
        let dst = Path::new(&wt_repo).join(rel.replace('/', "\\"));
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("worktree側のフォルダを作成できません: {e}"))?;
        }
        std::fs::copy(abs_file, &dst).map_err(|e| format!("暗号化envをコピーできません: {e}"))?;
        run_git(&wt_repo, &["add", rel])?;
        run_git(&wt_repo, &["commit", "-m", &commit_msg])?;
        run_git(&wt_repo, &["push", "-u", "origin", &branch])?;
        Ok(())
    })();

    let _ = run_git(repo, &["worktree", "remove", "--force", &wt_rel]);
    if let Err(e) = result {
        let _ = run_git(repo, &["branch", "-D", &branch]);
        return Err(e);
    }

    let remote = run_git(repo, &["remote", "get-url", "origin"])?;
    let (owner, repo_name) = parse_owner_repo(&remote)?;
    let client = github_client()?;
    let resp = client
        .post(format!(
            "https://api.github.com/repos/{owner}/{repo_name}/pulls"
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
    if !status.is_success() {
        return Err(format!(
            "PR作成に失敗しました（{status}）: {}（ブランチ {branch} はpush済みです）",
            v.get("message").and_then(|m| m.as_str()).unwrap_or("")
        ));
    }
    v.get("html_url")
        .and_then(|u| u.as_str())
        .map(|u| u.to_string())
        .ok_or_else(|| "PRのURLを取得できません".to_string())
}

pub async fn latest_deploy(repo: &str) -> Result<DeployStatus, String> {
    let remote = run_git(repo, &["remote", "get-url", "origin"])?;
    let (owner, repo_name) = parse_owner_repo(&remote)?;
    let client = github_client()?;
    let v: serde_json::Value = client
        .get(format!(
            "https://api.github.com/repos/{owner}/{repo_name}/actions/runs?branch=main&per_page=1"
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
    // 依存を増やさず、UNIX時刻（ミリ秒）から一意な枝名を作る
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{millis}")
}
