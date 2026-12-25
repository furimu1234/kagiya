//! git の SSH 署名設定（Windows 側 / WSL 側）。
//! 秘密鍵はパスを ssh-keygen と git に渡すだけで、中身は読まない。

use crate::{settings, wsl};
use serde::Serialize;
use ssh_key::PublicKey;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

/// パスフレーズ入力待ちなどで止まったままにならないようにする上限
const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
const TEST_DATA: &str = "kagiya signing test\n";

#[derive(Debug, Clone, PartialEq)]
enum Target {
    Windows,
    Wsl(String),
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct GitSigningStatus {
    pub target: String,
    pub git_available: bool,
    pub user_name: String,
    pub user_email: String,
    pub format: String,
    pub signing_key: String,
    pub commit_gpgsign: bool,
    pub tag_gpgsign: bool,
    pub allowed_signers_file: String,
    pub allowed_signers_exists: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GitSigningTest {
    pub ok: bool,
    pub message: String,
}

fn parse_target(target: &str) -> Result<Target, String> {
    if target == "windows" {
        return Ok(Target::Windows);
    }
    match target.strip_prefix("wsl:") {
        Some(distro) => {
            wsl::validate_distro(distro)?;
            Ok(Target::Wsl(distro.to_string()))
        }
        None => Err(format!("署名の設定先が不正です: {target}")),
    }
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// 子プロセスを実行し、時間内に終わらなければ止める
fn run(mut cmd: Command, stdin: Stdio, script: Option<&str>) -> Result<Output, String> {
    wsl::no_window(&mut cmd);
    let program = cmd.get_program().to_string_lossy().to_string();
    let mut child = cmd
        .stdin(stdin)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("{program}を起動できません: {e}"))?;
    if let (Some(text), Some(mut input)) = (script, child.stdin.take()) {
        // 途中で終了した場合の失敗理由は終了コードと stderr から拾う
        let _ = input.write_all(text.as_bytes());
    }
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < COMMAND_TIMEOUT => {
                std::thread::sleep(Duration::from_millis(20));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{program}が時間内に終わりませんでした"));
            }
            Err(e) => return Err(format!("{program}の終了を確認できません: {e}")),
        }
    }
    child
        .wait_with_output()
        .map_err(|e| format!("{program}の結果を読めません: {e}"))
}

/// wsl.exe の `--` 以降はログインシェルに再解釈されるため、
/// 引数で渡さずスクリプトを標準入力から渡す
fn run_wsl_script(distro: &str, script: &str) -> Result<Output, String> {
    let mut cmd = Command::new("wsl.exe");
    cmd.args(["-d", distro, "--", "sh", "-s"]);
    run(cmd, Stdio::piped(), Some(script))
}

fn wsl_git_script(args: &[&str]) -> String {
    let quoted: Vec<String> = args.iter().map(|a| sh_quote(a)).collect();
    format!("git {} </dev/null\n", quoted.join(" "))
}

fn run_git(target: &Target, args: &[&str]) -> Result<Output, String> {
    match target {
        Target::Windows => {
            let mut cmd = Command::new("git");
            cmd.args(args);
            run(cmd, Stdio::null(), None)
        }
        Target::Wsl(distro) => run_wsl_script(distro, &wsl_git_script(args)),
    }
}

fn failure_text(out: &Output) -> String {
    // wsl.exe 自身のエラーは UTF-16LE で stdout に出ることがある
    for bytes in [&out.stderr, &out.stdout] {
        let text = wsl::decode_wsl_output(bytes).trim().to_string();
        if !text.is_empty() {
            return text;
        }
    }
    format!("終了コード {}", out.status.code().unwrap_or(-1))
}

fn set_config(target: &Target, key: &str, value: &str) -> Result<(), String> {
    let out = run_git(target, &["config", "--global", "--replace-all", key, value])?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!("{key}を設定できません: {}", failure_text(&out)))
    }
}

fn unset_config(target: &Target, key: &str) -> Result<(), String> {
    let out = run_git(target, &["config", "--global", "--unset-all", key])?;
    // 5 = 対象の設定が無い
    if out.status.success() || out.status.code() == Some(5) {
        Ok(())
    } else {
        Err(format!("{key}を解除できません: {}", failure_text(&out)))
    }
}

fn is_true(value: &str) -> bool {
    ["true", "yes", "on", "1"]
        .iter()
        .any(|t| value.eq_ignore_ascii_case(t))
}

/// `git config -z --get-regexp` の出力（キー\n値\0 の繰り返し）を読む
fn parse_status(target: &str, output: &str) -> GitSigningStatus {
    let mut st = GitSigningStatus {
        target: target.to_string(),
        git_available: true,
        ..Default::default()
    };
    for entry in output.split('\0').filter(|e| !e.is_empty()) {
        // 値なしのキーは git では true と同じ扱い
        let (key, value) = entry.split_once('\n').unwrap_or((entry, "true"));
        match key.to_ascii_lowercase().as_str() {
            "gpg.format" => st.format = value.to_string(),
            "user.signingkey" => st.signing_key = value.to_string(),
            "user.name" => st.user_name = value.to_string(),
            "user.email" => st.user_email = value.to_string(),
            "commit.gpgsign" => st.commit_gpgsign = is_true(value),
            "tag.gpgsign" => st.tag_gpgsign = is_true(value),
            "gpg.ssh.allowedsignersfile" => st.allowed_signers_file = value.to_string(),
            _ => {}
        }
    }
    st
}

/// git が使えない場合はエラーにせず git_available=false で返す
fn read_status(name: &str, target: &Target) -> Result<GitSigningStatus, String> {
    let unavailable = GitSigningStatus {
        target: name.to_string(),
        ..Default::default()
    };
    let result = run_git(
        target,
        &[
            "config",
            "--global",
            "--includes",
            "-z",
            "--get-regexp",
            r"^(user|gpg|commit|tag)\.",
        ],
    );
    let Ok(out) = result else {
        return Ok(unavailable);
    };
    match out.status.code() {
        Some(0) => {}
        // 1 = 一致する設定が無い
        Some(1) if out.stderr.is_empty() => {}
        // 127 = WSL側のシェルが git を見つけられない
        Some(127) => return Ok(unavailable),
        _ => return Err(format!("gitの設定を読めません: {}", failure_text(&out))),
    }
    let mut st = parse_status(name, &String::from_utf8_lossy(&out.stdout));
    if !st.allowed_signers_file.is_empty() {
        let path = expand_home(target, &st.allowed_signers_file)?;
        st.allowed_signers_exists = Path::new(&local_path(target, &path)).exists();
    }
    Ok(st)
}

/// 設定を変える前やテストの前に、git が使えることを確かめる
fn require_git(name: &str, target: &Target) -> Result<GitSigningStatus, String> {
    let st = read_status(name, target)?;
    if st.git_available {
        Ok(st)
    } else {
        Err("gitを起動できません。インストールされているか確認してください".to_string())
    }
}

fn target_home(target: &Target) -> Result<String, String> {
    match target {
        Target::Windows => {
            let home = settings::home_dir().to_string_lossy().to_string();
            if home.is_empty() {
                Err("ホームフォルダを特定できません".to_string())
            } else {
                Ok(home)
            }
        }
        Target::Wsl(distro) => wsl::wsl_home(distro)
            .ok_or_else(|| format!("WSL（{distro}）のホームフォルダを特定できません")),
    }
}

fn join_target(target: &Target, home: &str, rel: &str) -> String {
    match target {
        Target::Windows => rel
            .split('/')
            .fold(Path::new(home).to_path_buf(), |p, s| p.join(s))
            .to_string_lossy()
            .to_string(),
        Target::Wsl(_) => format!("{}/{}", home.trim_end_matches('/'), rel),
    }
}

/// 設定先から見たパスを、このアプリから開けるパスにする
fn local_path(target: &Target, path: &str) -> String {
    match target {
        Target::Windows => path.to_string(),
        Target::Wsl(distro) => wsl::unc_for(distro, path),
    }
}

/// 鍵のパスを、設定先の git と ssh-keygen が読める形にする
fn key_path_for_target(target: &Target, key_path: &str) -> Result<String, String> {
    let key_path = key_path.trim();
    if key_path.is_empty() {
        return Err("署名に使う鍵を選んでください".to_string());
    }
    if key_path.chars().any(char::is_control) {
        return Err("鍵のパスに使えない文字が含まれています".to_string());
    }
    match target {
        Target::Windows => {
            if cfg!(windows) && key_path.starts_with('/') && !key_path.starts_with("//") {
                return Err("Windowsのgitには、Windowsから読める鍵を選んでください".to_string());
            }
            Ok(key_path.to_string())
        }
        Target::Wsl(distro) => {
            let conv = wsl::convert_path(key_path, Some(distro))?;
            match conv.distro {
                Some(d) if !d.eq_ignore_ascii_case(distro) => {
                    Err(format!("鍵が別のWSL（{d}）にあります"))
                }
                _ => Ok(conv.linux_path),
            }
        }
    }
}

fn validate_email(email: &str) -> Result<(), String> {
    // allowed_signers の principal ではカンマ・ワイルドカード・引用符・空白が特別な意味を持つ
    let bad = |c: char| c.is_whitespace() || c.is_control() || "\",*?!#".contains(c);
    if email.is_empty() || email.starts_with('-') || email.chars().any(bad) {
        return Err("メールアドレスの形式が不正です".to_string());
    }
    Ok(())
}

fn resolve_email(given: &str, configured: &str) -> Result<String, String> {
    let given = given.trim();
    let email = if given.is_empty() {
        configured.trim()
    } else {
        given
    };
    if email.is_empty() {
        return Err(
            "メールアドレスがありません。入力するか、gitのuser.emailを設定してください".to_string(),
        );
    }
    validate_email(email)?;
    Ok(email.to_string())
}

/// 公開鍵をコメントなしの「種別 本体」にする
fn bare_public_key(text: &str) -> Result<String, String> {
    let mut key = PublicKey::from_openssh(text.trim())
        .map_err(|_| "公開鍵の形式が不正です".to_string())?;
    key.set_comment("");
    key.to_openssh()
        .map(|s| s.trim().to_string())
        .map_err(|e| format!("公開鍵を変換できません: {e}"))
}

fn has_signer(content: &str, email: &str, public_key: &str) -> bool {
    content.lines().any(|line| {
        let mut tokens = line.split_whitespace();
        tokens.next() == Some(email)
            && public_key
                .split_whitespace()
                .all(|part| tokens.next() == Some(part))
    })
}

/// 署名鍵で登録されているメールアドレスを選ぶ。
/// 適用時に user.email と別のアドレスを使った場合も検証できるようにする
fn registered_email(content: &str, public_key: &str, configured: &str) -> Option<String> {
    if has_signer(content, configured, public_key) {
        return Some(configured.to_string());
    }
    content
        .lines()
        .filter_map(|line| line.split_whitespace().next())
        .find(|email| validate_email(email).is_ok() && has_signer(content, email, public_key))
        .map(str::to_string)
}

/// 「email 公開鍵」の行が無ければ追記する。既存の行には触らない
fn ensure_allowed_signer(path: &Path, email: &str, public_key: &str) -> Result<(), String> {
    let content = match fs::read(path) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).to_string(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("allowed_signersを読めません: {e}")),
    };
    if has_signer(&content, email, public_key) {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("SSHフォルダを作成できません: {e}"))?;
    }
    let separator = if content.is_empty() || content.ends_with('\n') {
        ""
    } else {
        "\n"
    };
    fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut f| f.write_all(format!("{separator}{email} {public_key}\n").as_bytes()))
        .map_err(|e| format!("allowed_signersへ書けません: {e}"))
}

fn apply_inner(
    name: &str,
    key_path: &str,
    public_key: &str,
    email: &str,
) -> Result<GitSigningStatus, String> {
    let target = parse_target(name)?;
    let key = key_path_for_target(&target, key_path)?;
    let public_key = bare_public_key(public_key)?;
    let current = require_git(name, &target)?;
    let email = resolve_email(email, &current.user_email)?;

    let signers = join_target(&target, &target_home(&target)?, ".ssh/allowed_signers");
    ensure_allowed_signer(
        Path::new(&local_path(&target, &signers)),
        &email,
        &public_key,
    )?;

    // 途中で失敗してもコミットできない状態を残さないよう、署名の有効化は最後にする
    for (k, v) in [
        ("gpg.ssh.allowedSignersFile", signers.as_str()),
        ("user.signingkey", key.as_str()),
        ("gpg.format", "ssh"),
        ("tag.gpgsign", "true"),
        ("commit.gpgsign", "true"),
    ] {
        set_config(&target, k, v)?;
    }
    read_status(name, &target)
}

fn remove_inner(name: &str) -> Result<GitSigningStatus, String> {
    let target = parse_target(name)?;
    require_git(name, &target)?;
    set_config(&target, "commit.gpgsign", "false")?;
    set_config(&target, "tag.gpgsign", "false")?;
    unset_config(&target, "user.signingkey")?;
    unset_config(&target, "gpg.format")?;
    read_status(name, &target)
}

fn expand_home(target: &Target, path: &str) -> Result<String, String> {
    match path.strip_prefix("~/") {
        Some(rel) => Ok(join_target(target, &target_home(target)?, rel)),
        None => Ok(path.to_string()),
    }
}

/// 端末でのパスフレーズ入力待ちを避け、すぐ失敗させる
const NO_PROMPT_ENV: [(&str, &str); 3] = [
    ("SSH_ASKPASS", "kagiya-no-askpass"),
    ("SSH_ASKPASS_REQUIRE", "force"),
    ("DISPLAY", ":0"),
];

fn sign_failed(detail: &str) -> String {
    let hint = if detail.to_ascii_lowercase().contains("passphrase") {
        "（パスフレーズ付きの鍵はssh-agentへの登録が必要です）"
    } else {
        ""
    };
    format!("署名に失敗しました{hint}: {detail}")
}

fn verify_failed(detail: &str) -> String {
    format!("署名の検証に失敗しました: {detail}")
}

fn sign_and_verify_local(key: &str, signers: &str, email: &str) -> Result<(), String> {
    // TempDir は関数を抜けるときに中身ごと削除される
    let dir = tempfile::tempdir().map_err(|e| format!("一時フォルダを作成できません: {e}"))?;
    let data = dir.path().join("data");
    let sig = dir.path().join("data.sig");
    fs::write(&data, TEST_DATA).map_err(|e| format!("一時ファイルを書けません: {e}"))?;

    let mut sign = Command::new("ssh-keygen");
    sign.args(["-Y", "sign", "-f", key, "-n", "git"])
        .arg(&data)
        .envs(NO_PROMPT_ENV);
    let out = run(sign, Stdio::null(), None)?;
    if !out.status.success() {
        return Err(sign_failed(&failure_text(&out)));
    }

    let input = fs::File::open(&data).map_err(|e| format!("一時ファイルを読めません: {e}"))?;
    let mut verify = Command::new("ssh-keygen");
    verify
        .args(["-Y", "verify", "-f", signers, "-I", email, "-n", "git", "-s"])
        .arg(&sig);
    let out = run(verify, Stdio::from(input), None)?;
    if !out.status.success() {
        return Err(verify_failed(&failure_text(&out)));
    }
    Ok(())
}

const EXIT_TEMP: i32 = 90;
const EXIT_SIGN: i32 = 91;
const EXIT_VERIFY: i32 = 92;

fn wsl_test_script(key: &str, signers: &str, email: &str) -> String {
    let env: Vec<String> = NO_PROMPT_ENV
        .iter()
        .map(|(k, v)| format!("{k}={}", sh_quote(v)))
        .collect();
    [
        format!("d=$(mktemp -d) || exit {EXIT_TEMP}"),
        "trap 'rm -rf \"$d\"' EXIT".to_string(),
        format!(
            "printf %s {} > \"$d/data\" || exit {EXIT_TEMP}",
            sh_quote(TEST_DATA)
        ),
        format!(
            "{} ssh-keygen -Y sign -f {} -n git \"$d/data\" </dev/null || exit {EXIT_SIGN}",
            env.join(" "),
            sh_quote(key)
        ),
        format!(
            "ssh-keygen -Y verify -f {} -I {} -n git -s \"$d/data.sig\" < \"$d/data\" || exit {EXIT_VERIFY}",
            sh_quote(signers),
            sh_quote(email)
        ),
        String::new(),
    ]
    .join("\n")
}

fn check_test_output(out: &Output) -> Result<(), String> {
    let detail = failure_text(out);
    match out.status.code() {
        Some(0) => Ok(()),
        Some(EXIT_TEMP) => Err(format!("一時ファイルを作成できません: {detail}")),
        Some(EXIT_SIGN) => Err(sign_failed(&detail)),
        Some(EXIT_VERIFY) => Err(verify_failed(&detail)),
        _ => Err(format!("署名テストを実行できません: {detail}")),
    }
}

fn run_test(name: &str) -> Result<String, String> {
    let target = parse_target(name)?;
    let st = require_git(name, &target)?;
    if st.format != "ssh" {
        return Err(
            "gitのSSH署名が設定されていません（gpg.formatがsshではありません）".to_string(),
        );
    }
    if st.signing_key.is_empty() {
        return Err("署名に使う鍵（user.signingkey）が設定されていません".to_string());
    }
    if st.signing_key.starts_with("key::") || st.signing_key.starts_with("ssh-") {
        return Err(
            "user.signingkeyに公開鍵が直接書かれているため、テストできません。鍵ファイルのパスを設定してください"
                .to_string(),
        );
    }
    if st.allowed_signers_file.is_empty() {
        return Err("gpg.ssh.allowedSignersFileが設定されていません".to_string());
    }
    let key = expand_home(&target, &st.signing_key)?;
    let signers = expand_home(&target, &st.allowed_signers_file)?;

    // 公開鍵が読めなければ user.email で検証する
    let pub_path = format!("{}.pub", key.strip_suffix(".pub").unwrap_or(&key));
    let registered = fs::read_to_string(local_path(&target, &pub_path))
        .ok()
        .and_then(|text| bare_public_key(&text).ok())
        .and_then(|public_key| {
            let content = fs::read_to_string(local_path(&target, &signers)).ok()?;
            registered_email(&content, &public_key, st.user_email.trim())
        });
    let email = resolve_email(registered.as_deref().unwrap_or(""), &st.user_email)?;
    match &target {
        Target::Windows => sign_and_verify_local(&key, &signers, &email)?,
        Target::Wsl(distro) => {
            let script = wsl_test_script(&key, &signers, &email);
            check_test_output(&run_wsl_script(distro, &script)?)?;
        }
    }
    Ok(format!("署名と検証に成功しました（{email}）"))
}

fn test_inner(name: &str) -> GitSigningTest {
    match run_test(name) {
        Ok(message) => GitSigningTest { ok: true, message },
        Err(message) => GitSigningTest { ok: false, message },
    }
}

#[tauri::command]
pub async fn git_signing_status(target: String) -> Result<GitSigningStatus, String> {
    tauri::async_runtime::spawn_blocking(move || read_status(&target, &parse_target(&target)?))
        .await
        .map_err(|e| format!("git署名の操作に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn git_signing_apply(
    target: String,
    key_path: String,
    public_key: String,
    email: String,
) -> Result<GitSigningStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        apply_inner(&target, &key_path, &public_key, &email)
    })
    .await
    .map_err(|e| format!("git署名の操作に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn git_signing_remove(target: String) -> Result<GitSigningStatus, String> {
    tauri::async_runtime::spawn_blocking(move || remove_inner(&target))
        .await
        .map_err(|e| format!("git署名の操作に失敗しました: {e}"))?
}

#[tauri::command]
pub async fn git_signing_test(target: String) -> Result<GitSigningTest, String> {
    tauri::async_runtime::spawn_blocking(move || test_inner(&target))
        .await
        .map_err(|e| format!("git署名の操作に失敗しました: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILM+rvN+ot98qgEN796jTiQfZfG1KaT0PtFDJ/XFSqti";

    #[test]
    fn parses_targets() {
        assert_eq!(parse_target("windows").unwrap(), Target::Windows);
        assert_eq!(
            parse_target("wsl:Ubuntu").unwrap(),
            Target::Wsl("Ubuntu".to_string())
        );
        for bad in ["", "wsl:", "wsl:-x", r"wsl:a\b", "linux"] {
            assert!(parse_target(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn quotes_shell_arguments() {
        assert_eq!(
            wsl_git_script(&["config", "it's $HOME"]),
            "git 'config' 'it'\\''s $HOME' </dev/null\n"
        );
    }

    #[test]
    fn parses_config_output() {
        let output = [
            "gpg.format\nssh",
            "user.signingkey\n/home/you/.ssh/id",
            "commit.gpgsign",
            "tag.gpgsign\nfalse",
            "gpg.ssh.allowedsignersfile\n/s",
            "user.email\nyou@example.com",
            "",
        ]
        .join("\0");
        let st = parse_status("windows", &output);
        assert!(st.git_available && st.commit_gpgsign && !st.tag_gpgsign);
        assert_eq!(st.format, "ssh");
        assert_eq!(st.signing_key, "/home/you/.ssh/id");
        assert_eq!(st.allowed_signers_file, "/s");
        assert_eq!(st.user_email, "you@example.com");
        assert!(!parse_status("windows", "").commit_gpgsign);
    }

    #[test]
    fn picks_email_registered_for_key() {
        let content = format!("x@example.com ssh-ed25519 AAAA\nb@example.com {KEY}\n");
        let pick = |configured: &str| registered_email(&content, KEY, configured);
        assert_eq!(pick("b@example.com").as_deref(), Some("b@example.com"));
        assert_eq!(pick("x@example.com").as_deref(), Some("b@example.com"));
        assert_eq!(registered_email("", KEY, "b@example.com"), None);
    }

    #[test]
    fn resolves_email() {
        assert_eq!(
            resolve_email(" ", "a@example.com").unwrap(),
            "a@example.com"
        );
        assert_eq!(
            resolve_email("b@example.com", "a@example.com").unwrap(),
            "b@example.com"
        );
        assert!(resolve_email("", "").is_err());
        assert!(resolve_email("a@example.com\n*", "").is_err());
    }

    #[test]
    fn converts_key_path_for_wsl() {
        let t = Target::Wsl("Ubuntu".to_string());
        for path in [r"\\wsl$\Ubuntu\home\you\.ssh\id", "/home/you/.ssh/id"] {
            assert_eq!(key_path_for_target(&t, path).unwrap(), "/home/you/.ssh/id");
        }
        assert!(key_path_for_target(&t, r"\\wsl$\Other\home\you\.ssh\id").is_err());
    }

    #[test]
    fn appends_signer_once_and_keeps_existing_lines() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".ssh").join("allowed_signers");
        let key = bare_public_key(&format!("{KEY} comment")).unwrap();
        assert_eq!(key, KEY);
        ensure_allowed_signer(&path, "a@example.com", &key).unwrap();
        ensure_allowed_signer(&path, "a@example.com", &key).unwrap();
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            format!("a@example.com {KEY}\n")
        );
        // 末尾改行の無い既存ファイルでも行がつながらない
        fs::write(&path, "x@example.com ssh-ed25519 AAAA").unwrap();
        ensure_allowed_signer(&path, "a@example.com", &key).unwrap();
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            format!("x@example.com ssh-ed25519 AAAA\na@example.com {KEY}\n")
        );
    }

    /// ssh-keygen が必要なため通常は実行しない（cargo test -- --ignored）
    #[cfg(unix)]
    #[test]
    #[ignore]
    fn signs_and_verifies_with_ssh_keygen() {
        let dir = tempfile::tempdir().unwrap();
        let path = |n: &str| dir.path().join(n).to_string_lossy().to_string();
        let signers = path("allowed_signers");
        for (name, passphrase) in [("plain", ""), ("locked", "test-passphrase")] {
            let status = Command::new("ssh-keygen")
                .args(["-q", "-t", "ed25519", "-N", passphrase, "-f", &path(name)])
                .status()
                .unwrap();
            assert!(status.success());
            let text = fs::read_to_string(path(&format!("{name}.pub"))).unwrap();
            let key = bare_public_key(&text).unwrap();
            ensure_allowed_signer(Path::new(&signers), "a@example.com", &key).unwrap();
        }
        // WSL へ渡すスクリプトを手元の sh で実行する
        let via_script = |key: &str, email: &str| {
            let mut sh = Command::new("sh");
            sh.arg("-s");
            let script = wsl_test_script(key, &signers, email);
            check_test_output(&run(sh, Stdio::piped(), Some(&script)).unwrap())
        };
        let (plain, locked) = (path("plain"), path("locked"));
        sign_and_verify_local(&plain, &signers, "a@example.com").unwrap();
        via_script(&plain, "a@example.com").unwrap();

        for e in [
            sign_and_verify_local(&plain, &signers, "b@example.com").unwrap_err(),
            via_script(&plain, "b@example.com").unwrap_err(),
        ] {
            assert!(e.contains("検証に失敗"), "{e}");
        }
        for e in [
            sign_and_verify_local(&locked, &signers, "a@example.com").unwrap_err(),
            via_script(&locked, "a@example.com").unwrap_err(),
        ] {
            assert!(e.contains("署名に失敗"), "{e}");
        }
    }
}
