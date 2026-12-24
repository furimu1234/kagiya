use crate::settings::{self, TunnelConfig};
use crate::wsl;
use serde::Serialize;
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};
use std::net::{TcpStream, ToSocketAddrs};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

// SSHトンネル（LocalForward）の自動接続。
// アプリ起動中だけシステムのsshでトンネルを張り、終了時に子プロセスを止める。
// 既にローカルポートへ接続できる場合は、kagiyaの残存プロセスなら張り直し、それ以外は「既存の接続を使用中（kagiya管理外）」とする。
// 子プロセスはWindowsのJob Object（KILL_ON_JOB_CLOSE）に入れ、アプリ終了・アップデート再起動で残らないようにする。

#[derive(Debug, Clone, Serialize)]
pub struct TunnelStatus {
    /// disabled / stopped / connecting / connected / external / error
    pub state: String,
    pub message: String,
    pub enabled: bool,
    pub local_port: u16,
}

struct Inner {
    child: Option<Child>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    state: String,
    message: String,
    /// 現在のトンネルに使っている設定（変更検知用）
    active_config: Option<TunnelConfig>,
    /// 自動再接続を続けるかどうか
    desired: bool,
    /// 設定変更・停止のたびに増える。古い監視スレッドを止めるため
    generation: u64,
    retry_count: u32,
}

impl Default for Inner {
    fn default() -> Self {
        Inner {
            child: None,
            stderr_tail: Arc::new(Mutex::new(VecDeque::new())),
            state: "stopped".to_string(),
            message: String::new(),
            active_config: None,
            desired: false,
            generation: 0,
            retry_count: 0,
        }
    }
}

fn inner() -> &'static Mutex<Inner> {
    static INNER: OnceLock<Mutex<Inner>> = OnceLock::new();
    INNER.get_or_init(|| Mutex::new(Inner::default()))
}

fn status_of(g: &Inner, cfg: &TunnelConfig) -> TunnelStatus {
    TunnelStatus {
        state: g.state.clone(),
        message: g.message.clone(),
        enabled: cfg.enabled,
        local_port: cfg.local_port,
    }
}

fn port_reachable(port: u16) -> bool {
    let addr = ("127.0.0.1", port)
        .to_socket_addrs()
        .ok()
        .and_then(|mut it| it.next());
    match addr {
        Some(a) => TcpStream::connect_timeout(&a, Duration::from_millis(500)).is_ok(),
        None => false,
    }
}

fn validate(cfg: &TunnelConfig) -> Result<(), String> {
    let host = cfg.host.trim();
    if host.is_empty() {
        return Err("SSHトンネルの接続先が未入力です。設定タブで入力してください".to_string());
    }
    // オプション注入と空白混入を防ぐ
    for (label, v) in [("接続先", host), ("ユーザー名", cfg.user.trim())] {
        if v.starts_with('-') || v.chars().any(|c| c.is_whitespace()) {
            return Err(format!("SSHトンネルの{label}の形式が不正です"));
        }
    }
    let remote = cfg.remote_host.trim();
    if remote.is_empty()
        || remote.starts_with('-')
        || remote.chars().any(|c| c.is_whitespace() || c == ':')
    {
        return Err("SSHトンネルの転送先ホストの形式が不正です".to_string());
    }
    if cfg.local_port == 0 || cfg.remote_port == 0 {
        return Err("SSHトンネルのポートは1〜65535で入力してください".to_string());
    }
    Ok(())
}

/// ssh の引数を組み立てる。ユーザー名が空欄なら接続先はssh configのHost名として扱う。
fn build_args(cfg: &TunnelConfig) -> Vec<String> {
    let mut args: Vec<String> = [
        "-N",
        "-o",
        "BatchMode=yes",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ConnectTimeout=15",
        "-o",
        "ServerAliveInterval=30",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "StrictHostKeyChecking=accept-new",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let identity = cfg.identity_file.trim();
    if !identity.is_empty() {
        args.push("-i".to_string());
        args.push(identity.to_string());
        args.push("-o".to_string());
        args.push("IdentitiesOnly=yes".to_string());
    }
    args.push("-L".to_string());
    args.push(format!(
        "127.0.0.1:{}:{}:{}",
        cfg.local_port,
        cfg.remote_host.trim(),
        cfg.remote_port
    ));
    let user = cfg.user.trim();
    if user.is_empty() {
        args.push(cfg.host.trim().to_string());
    } else {
        args.push(format!("{}@{}", user, cfg.host.trim()));
    }
    args
}

/// sshの標準エラーから、対処が分かるメッセージを作る
fn classify_error(stderr: &str, cfg: &TunnelConfig) -> String {
    let s = stderr.to_lowercase();
    if (s.contains("bind") || s.contains("cannot listen") || s.contains("could not request"))
        && (s.contains("permission denied") || s.contains("access is denied"))
    {
        return format!(
            "ローカルポート{}を開けませんでした。Windowsでは443などの低いポートは管理者権限が必要な場合があります。kagiyaを管理者として実行するか、ローカルポートを別の番号（例: 8443）に変えてvaultのURLも合わせてください",
            cfg.local_port
        );
    }
    if s.contains("address already in use") || s.contains("cannot listen to port") {
        return format!(
            "ローカルポート{}は既に使われています。手動トンネルが張られていないか、別のプログラムが使っていないか確認してください",
            cfg.local_port
        );
    }
    if s.contains("bad permissions") {
        return "秘密鍵ファイルの権限が緩すぎてsshに拒否されました。鍵ファイルのアクセス権を確認してください".to_string();
    }
    if s.contains("permission denied") || s.contains("passphrase") || s.contains("no such identity") {
        return "SSH認証に失敗しました。鍵ファイルの指定と、鍵にパスフレーズが付いていないか（付いている場合はssh-agentへ登録するか、パスフレーズなしの鍵を使う）を確認してください。対話入力は行いません".to_string();
    }
    if s.contains("could not resolve hostname") || s.contains("name or service not known") {
        return "接続先の名前を解決できませんでした。ホスト名、またはssh configのHost名が正しいか確認してください".to_string();
    }
    if s.contains("host key verification failed") {
        return "ホスト鍵の検証に失敗しました。known_hostsの該当行を確認してください".to_string();
    }
    if s.contains("connection timed out") || s.contains("connection refused") || s.contains("network is unreachable") {
        return "SSHサーバーへ接続できませんでした。接続先とネットワーク（VPN等）を確認してください".to_string();
    }
    let last = stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
    if last.is_empty() {
        "SSHトンネルが切断されました".to_string()
    } else {
        format!("SSHトンネルが切断されました: {last}")
    }
}

fn backoff_secs(retry_count: u32) -> u64 {
    // 5秒から倍々に増やし、上限60秒
    let shift = retry_count.min(4);
    (5u64 << shift).min(60)
}


fn external_message(cfg: &TunnelConfig) -> String {
    format!(
        "既存の接続を使用中（kagiya管理外）: ローカルポート{}へ既に接続できます。手動トンネル等のためkagiyaでは開始・停止を管理しません",
        cfg.local_port
    )
}

/// 現在の状態が「既存の接続を使用中（kagiya管理外）」かどうか
pub fn is_external() -> bool {
    inner()
        .lock()
        .map(|g| g.state == "external" && g.child.is_none())
        .unwrap_or(false)
}

/// sshコマンドラインがkagiyaが張ったトンネルのものかどうか。
/// 転送指定・宛先に加え、kagiya固有のオプション（BatchMode / ExitOnForwardFailure）まで一致した場合だけ真とする。
fn command_line_matches(cmdline: &str, cfg: &TunnelConfig) -> bool {
    let spec = format!(
        "127.0.0.1:{}:{}:{}",
        cfg.local_port,
        cfg.remote_host.trim(),
        cfg.remote_port
    );
    let user = cfg.user.trim();
    let dest = if user.is_empty() {
        cfg.host.trim().to_string()
    } else {
        format!("{}@{}", user, cfg.host.trim())
    };
    cmdline.contains(&spec)
        && cmdline.contains("BatchMode=yes")
        && cmdline.contains("ExitOnForwardFailure=yes")
        && cmdline.split_whitespace().any(|tok| tok.trim_matches('"') == dest)
}

/// kagiyaの残存sshプロセス（前回終了時に残ったもの）を止めて張り直せるようにする。
/// 止めた場合はtrue。判定できない・該当なしの場合はfalse（既存接続として扱う）。
#[cfg(windows)]
fn reclaim_orphan(cfg: &TunnelConfig) -> bool {
    let mut cmd = Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='ssh.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null());
    wsl::no_window(&mut cmd);
    let Ok(out) = cmd.output() else { return false };
    if !out.status.success() {
        return false;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text.trim()) else {
        return false;
    };
    let items: Vec<&serde_json::Value> = match &value {
        serde_json::Value::Array(a) => a.iter().collect(),
        serde_json::Value::Object(_) => vec![&value],
        _ => return false,
    };
    let mut killed = false;
    for item in items {
        let cmdline = item.get("CommandLine").and_then(|v| v.as_str()).unwrap_or("");
        let pid = item.get("ProcessId").and_then(|v| v.as_u64());
        if let (true, Some(pid)) = (command_line_matches(cmdline, cfg), pid) {
            let mut kill = Command::new("taskkill");
            kill.args(["/PID", &pid.to_string(), "/F"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            wsl::no_window(&mut kill);
            if kill.status().map(|s| s.success()).unwrap_or(false) {
                killed = true;
            }
        }
    }
    if killed {
        // ポートが空くまで少し待つ
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline && port_reachable(cfg.local_port) {
            std::thread::sleep(Duration::from_millis(200));
        }
    }
    killed && !port_reachable(cfg.local_port)
}

#[cfg(not(windows))]
fn reclaim_orphan(_cfg: &TunnelConfig) -> bool {
    false
}

/// 子プロセスをJob Object（KILL_ON_JOB_CLOSE）へ入れる。
/// アプリが終了・強制終了・アップデート再起動しても、sshだけが残らない。
#[cfg(windows)]
fn assign_to_job(child: &Child) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    static JOB: OnceLock<usize> = OnceLock::new();
    let job = *JOB.get_or_init(|| unsafe {
        let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
        if handle.is_null() {
            return 0;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            return 0;
        }
        // ハンドルは意図的に閉じない。プロセス終了時にOSが閉じ、子も一緒に終了する
        handle as usize
    });
    if job != 0 {
        unsafe {
            let _ = AssignProcessToJobObject(
                job as HANDLE,
                child.as_raw_handle() as HANDLE,
            );
        }
    }
}

#[cfg(not(windows))]
fn assign_to_job(_child: &Child) {}

fn spawn_ssh(cfg: &TunnelConfig) -> Result<(Child, Arc<Mutex<VecDeque<String>>>), String> {
    let mut cmd = Command::new("ssh");
    cmd.args(build_args(cfg))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    wsl::no_window(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("sshを起動できません（Windows OpenSSHが入っているか確認してください）: {e}"))?;
    assign_to_job(&child);
    let tail = Arc::new(Mutex::new(VecDeque::new()));
    if let Some(stderr) = child.stderr.take() {
        let tail2 = Arc::clone(&tail);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut buf = Vec::new();
            // 行単位で読む。sshは改行なしで終わることもあるため最後に残りも拾う
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) => break,
                    Ok(_) => {
                        let line = String::from_utf8_lossy(&buf).trim().to_string();
                        if !line.is_empty() {
                            if let Ok(mut t) = tail2.lock() {
                                t.push_back(line);
                                while t.len() > 20 {
                                    t.pop_front();
                                }
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            let _ = reader.read_to_end(&mut buf);
        });
    }
    Ok((child, tail))
}

fn tail_text(tail: &Arc<Mutex<VecDeque<String>>>) -> String {
    tail.lock()
        .map(|t| t.iter().cloned().collect::<Vec<_>>().join("\n"))
        .unwrap_or_default()
}

/// ロック保持中に呼ぶ: 子プロセスを止める
fn kill_child(g: &mut Inner) {
    if let Some(mut child) = g.child.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// 監視スレッド: 切断を検知して自動再接続する
fn spawn_supervisor(generation: u64) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(2));
        let (cfg, exited) = {
            let Ok(mut g) = inner().lock() else { return };
            if g.generation != generation || !g.desired {
                return;
            }
            let Some(cfg) = g.active_config.clone() else { return };
            let exited = match g.child.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(_)) => true,
                    Ok(None) => false,
                    Err(_) => true,
                },
                None => false,
            };
            if exited {
                g.child = None;
            } else if g.child.is_some() {
                // 生きていれば到達確認で状態を更新する
                if port_reachable(cfg.local_port) {
                    if g.state != "connected" {
                        g.state = "connected".to_string();
                        g.message = format!(
                            "トンネル接続中（127.0.0.1:{} → {}:{}）",
                            cfg.local_port, cfg.remote_host, cfg.remote_port
                        );
                        g.retry_count = 0;
                    }
                } else if g.state == "connected" {
                    g.state = "connecting".to_string();
                    g.message = "トンネルの到達確認中…".to_string();
                }
            }
            (cfg, exited)
        };
        if !exited {
            continue;
        }
        // 切断: 理由を記録して、間隔を空けて再試行する
        let wait = {
            let Ok(mut g) = inner().lock() else { return };
            if g.generation != generation || !g.desired {
                return;
            }
            let reason = classify_error(&tail_text(&g.stderr_tail), &cfg);
            g.retry_count += 1;
            let wait = backoff_secs(g.retry_count - 1);
            g.state = "error".to_string();
            g.message = format!("{reason}（{}秒後に再接続を試みます）", wait);
            wait
        };
        // 待機中も停止・設定変更にすぐ反応する
        let deadline = Instant::now() + Duration::from_secs(wait);
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(500));
            let Ok(g) = inner().lock() else { return };
            if g.generation != generation || !g.desired {
                return;
            }
        }
        // 再試行。残存プロセスなら張り直し、既にポートへ届くなら外部トンネルとして扱う
        if port_reachable(cfg.local_port) && !reclaim_orphan(&cfg) {
            if let Ok(mut g) = inner().lock() {
                if g.generation == generation && g.desired && g.child.is_none() {
                    g.state = "external".to_string();
                    g.message = external_message(&cfg);
                    g.retry_count = 0;
                }
            }
            continue;
        }
        match spawn_ssh(&cfg) {
            Ok((child, tail)) => {
                let Ok(mut g) = inner().lock() else { return };
                if g.generation != generation || !g.desired {
                    let mut child = child;
                    let _ = child.kill();
                    let _ = child.wait();
                    return;
                }
                g.child = Some(child);
                g.stderr_tail = tail;
                g.state = "connecting".to_string();
                g.message = "トンネル再接続中…".to_string();
            }
            Err(e) => {
                if let Ok(mut g) = inner().lock() {
                    if g.generation == generation && g.desired {
                        g.state = "error".to_string();
                        g.message = e;
                    }
                }
            }
        }
    });
}

/// 設定に合わせてトンネルの状態を整える。wait=true の場合は接続できるまで少し待つ。
fn reconcile(cfg: &TunnelConfig, manual: bool, wait: bool) -> TunnelStatus {
    if !cfg.enabled && !manual {
        stop_internal();
        if let Ok(mut g) = inner().lock() {
            g.state = "disabled".to_string();
            g.message = "SSHトンネルは無効です".to_string();
            return status_of(&g, cfg);
        }
        return TunnelStatus {
            state: "disabled".to_string(),
            message: "SSHトンネルは無効です".to_string(),
            enabled: false,
            local_port: cfg.local_port,
        };
    }
    if let Err(e) = validate(cfg) {
        if let Ok(mut g) = inner().lock() {
            g.state = "error".to_string();
            g.message = e;
            return status_of(&g, cfg);
        }
    }

    // 前回終了時に残ったkagiyaのsshがポートを掴んでいる場合は止めて張り直す
    if port_reachable(cfg.local_port) {
        let has_child = inner()
            .lock()
            .map(|g| g.child.is_some())
            .unwrap_or(false);
        if !has_child {
            reclaim_orphan(cfg);
        }
    }

    let generation = {
        let Ok(mut g) = inner().lock() else {
            return TunnelStatus {
                state: "error".to_string(),
                message: "トンネル状態を取得できません".to_string(),
                enabled: cfg.enabled,
                local_port: cfg.local_port,
            };
        };
        let config_changed = g.active_config.as_ref() != Some(cfg);
        if config_changed {
            kill_child(&mut g);
            g.generation += 1;
            g.retry_count = 0;
            g.active_config = Some(cfg.clone());
        }
        g.desired = true;

        // 既に子プロセスが生きている場合
        let child_alive = match g.child.as_mut() {
            Some(child) => matches!(child.try_wait(), Ok(None)),
            None => false,
        };
        if child_alive {
            if port_reachable(cfg.local_port) {
                g.state = "connected".to_string();
                g.message = format!(
                    "トンネル接続中（127.0.0.1:{} → {}:{}）",
                    cfg.local_port, cfg.remote_host, cfg.remote_port
                );
            } else if g.state != "connecting" {
                g.state = "connecting".to_string();
                g.message = "トンネル接続中…".to_string();
            }
            return status_of(&g, cfg);
        }
        g.child = None;

        // 手動トンネル等で既に届く場合はエラーにしない
        if port_reachable(cfg.local_port) {
            g.state = "external".to_string();
            g.message = external_message(&cfg);
            g.retry_count = 0;
            let gen = g.generation;
            drop(g);
            spawn_supervisor(gen);
            return current_status(cfg);
        }

        match spawn_ssh(cfg) {
            Ok((child, tail)) => {
                g.child = Some(child);
                g.stderr_tail = tail;
                g.state = "connecting".to_string();
                g.message = "トンネル接続中…".to_string();
                g.generation
            }
            Err(e) => {
                g.state = "error".to_string();
                g.message = e;
                return status_of(&g, cfg);
            }
        }
    };
    spawn_supervisor(generation);

    if wait {
        // 接続できるか、sshが落ちるまで最大10秒待つ
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if port_reachable(cfg.local_port) {
                if let Ok(mut g) = inner().lock() {
                    if g.child.is_some() {
                        g.state = "connected".to_string();
                        g.message = format!(
                            "トンネル接続中（127.0.0.1:{} → {}:{}）",
                            cfg.local_port, cfg.remote_host, cfg.remote_port
                        );
                        g.retry_count = 0;
                    }
                }
                break;
            }
            let child_dead = {
                let Ok(mut g) = inner().lock() else { break };
                match g.child.as_mut() {
                    Some(child) => matches!(child.try_wait(), Ok(Some(_)) | Err(_)),
                    None => true,
                }
            };
            if child_dead {
                // 監視スレッドが理由を記録して再試行する。少し待って状態を拾う
                std::thread::sleep(Duration::from_millis(600));
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    current_status(cfg)
}

fn current_status(cfg: &TunnelConfig) -> TunnelStatus {
    match inner().lock() {
        Ok(g) => status_of(&g, cfg),
        Err(_) => TunnelStatus {
            state: "error".to_string(),
            message: "トンネル状態を取得できません".to_string(),
            enabled: cfg.enabled,
            local_port: cfg.local_port,
        },
    }
}

fn stop_internal() {
    if let Ok(mut g) = inner().lock() {
        g.desired = false;
        g.generation += 1;
        kill_child(&mut g);
        if g.state != "disabled" {
            g.state = "stopped".to_string();
            g.message = "トンネルは停止しています".to_string();
        }
    }
}

/// アプリ起動時・設定保存時に呼ぶ（待たない）
pub fn reconcile_async(app: &tauri::AppHandle) {
    let Ok(s) = settings::load(app) else { return };
    let cfg = s.tunnel.clone();
    std::thread::spawn(move || {
        reconcile(&cfg, false, false);
    });
}

/// vault操作の前に呼ぶ。有効なのに届かない場合は理由を返して止める。
pub fn ensure_for_vault(app: &tauri::AppHandle) -> Result<(), String> {
    let s = settings::load(app)?;
    let cfg = s.tunnel.clone();
    if !cfg.enabled {
        return Ok(());
    }
    let st = reconcile(&cfg, false, true);
    match st.state.as_str() {
        "connected" | "external" => Ok(()),
        _ => {
            if port_reachable(cfg.local_port) {
                Ok(())
            } else {
                Err(format!(
                    "SSHトンネルへ接続できていないため、vaultへ届きません。{}",
                    st.message
                ))
            }
        }
    }
}

/// アプリ終了時に子プロセスを確実に止める
pub fn shutdown() {
    stop_internal();
}

#[tauri::command]
pub fn tunnel_status(app: tauri::AppHandle) -> Result<TunnelStatus, String> {
    let s = settings::load(&app)?;
    let cfg = s.tunnel.clone();
    // 状態表示のついでに、生きている子の到達確認だけ軽く更新する
    if let Ok(mut g) = inner().lock() {
        if !cfg.enabled && !g.desired {
            g.state = "disabled".to_string();
            g.message = "SSHトンネルは無効です".to_string();
        } else if g.child.is_some() && port_reachable(cfg.local_port) && g.state != "connected" {
            g.state = "connected".to_string();
            g.message = format!(
                "トンネル接続中（127.0.0.1:{} → {}:{}）",
                cfg.local_port, cfg.remote_host, cfg.remote_port
            );
        }
    }
    Ok(current_status(&cfg))
}

#[tauri::command]
pub fn tunnel_start(app: tauri::AppHandle) -> Result<TunnelStatus, String> {
    let s = settings::load(&app)?;
    Ok(reconcile(&s.tunnel, true, true))
}

#[tauri::command]
pub fn tunnel_stop(app: tauri::AppHandle) -> Result<TunnelStatus, String> {
    let s = settings::load(&app)?;
    let cfg = s.tunnel.clone();
    let was_external = inner()
        .lock()
        .map(|g| g.state == "external" && g.child.is_none())
        .unwrap_or(false);
    stop_internal();
    if was_external && port_reachable(cfg.local_port) {
        // 外部で張られたトンネルはkagiyaでは止められない
        if let Ok(mut g) = inner().lock() {
            g.state = "external".to_string();
            g.message = external_message(&cfg);
        }
    }
    Ok(current_status(&cfg))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> TunnelConfig {
        TunnelConfig {
            enabled: true,
            host: "server.example.com".to_string(),
            user: "you".to_string(),
            identity_file: String::new(),
            local_port: 443,
            remote_host: "127.0.0.1".to_string(),
            remote_port: 8443,
        }
    }

    #[test]
    fn args_with_user_and_identity() {
        let mut c = cfg();
        c.identity_file = "C:\\Users\\you\\.ssh\\id_ed25519_server".to_string();
        let args = build_args(&c);
        assert!(args.windows(2).any(|w| w == ["-L", "127.0.0.1:443:127.0.0.1:8443"]));
        assert!(args.windows(2).any(|w| w[0] == "-i"));
        assert_eq!(args.last().unwrap(), "you@server.example.com");
        assert!(args.iter().any(|a| a == "BatchMode=yes"));
        assert!(args.iter().any(|a| a == "ExitOnForwardFailure=yes"));
    }

    #[test]
    fn args_alias_mode_without_user() {
        let mut c = cfg();
        c.host = "myserver".to_string();
        c.user = String::new();
        let args = build_args(&c);
        assert_eq!(args.last().unwrap(), "myserver");
        assert!(!args.iter().any(|a| a.contains('@')));
    }

    #[test]
    fn validate_rejects_option_injection() {
        let mut c = cfg();
        c.host = "-oProxyCommand=evil".to_string();
        assert!(validate(&c).is_err());
        let mut c = cfg();
        c.host = "a b".to_string();
        assert!(validate(&c).is_err());
        let mut c = cfg();
        c.local_port = 0;
        assert!(validate(&c).is_err());
        assert!(validate(&cfg()).is_ok());
    }

    #[test]
    fn classify_bind_permission() {
        let msg = classify_error(
            "bind [127.0.0.1]:443: Permission denied\nchannel_setup_fwd_listener_tcpip: cannot listen to port: 443",
            &cfg(),
        );
        assert!(msg.contains("管理者"));
    }

    #[test]
    fn classify_auth_failure() {
        let msg = classify_error("you@server.example.com: Permission denied (publickey).", &cfg());
        assert!(msg.contains("パスフレーズ"));
    }

    #[test]
    fn command_line_matches_only_kagiya_tunnel() {
        let c = cfg();
        let ours = "ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -L 127.0.0.1:443:127.0.0.1:8443 you@server.example.com";
        assert!(command_line_matches(ours, &c));
        // 手動トンネル（固有オプションなし）は対象にしない
        let manual = "ssh -N -L 127.0.0.1:443:127.0.0.1:8443 you@server.example.com";
        assert!(!command_line_matches(manual, &c));
        // 転送先が違うものは対象にしない
        let other = "ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -L 127.0.0.1:443:127.0.0.1:8080 you@server.example.com";
        assert!(!command_line_matches(other, &c));
    }

    #[test]
    fn backoff_caps_at_60() {
        assert_eq!(backoff_secs(0), 5);
        assert_eq!(backoff_secs(1), 10);
        assert_eq!(backoff_secs(2), 20);
        assert_eq!(backoff_secs(10), 60);
    }
}
