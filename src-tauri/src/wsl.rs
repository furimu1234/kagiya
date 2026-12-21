use std::process::Command;

/// WSL の UNC パス（\\wsl.localhost\<distro>\... / \\wsl$\<distro>\...）を分解したもの
pub struct WslPath {
    pub distro: String,
    pub linux: String,
}

pub fn parse_wsl_unc(path: &str) -> Option<WslPath> {
    let normalized = path.replace('\\', "/");
    let mut rest = None;
    for prefix in ["//wsl.localhost/", "//wsl$/"] {
        if normalized.len() >= prefix.len()
            && normalized[..prefix.len()].eq_ignore_ascii_case(prefix)
        {
            rest = Some(&normalized[prefix.len()..]);
            break;
        }
    }
    let rest = rest?;
    let mut parts = rest.splitn(2, '/');
    let distro = parts.next()?.trim().to_string();
    if distro.is_empty() {
        return None;
    }
    let tail = parts.next().unwrap_or("");
    let linux = format!("/{}", tail.trim_matches('/'));
    Some(WslPath { distro, linux })
}

/// Windows のパス（C:\Users\...）を WSL から見たパス（/mnt/c/Users/...）へ変換する
pub fn windows_to_wsl_path(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    let bytes = normalized.as_bytes();
    if bytes.len() >= 3 && bytes[1] == b':' && bytes[2] == b'/' {
        let drive = (bytes[0] as char).to_ascii_lowercase();
        return format!("/mnt/{}{}", drive, &normalized[2..]);
    }
    normalized
}

pub fn unc_for(distro: &str, linux_path: &str) -> String {
    format!(
        "\\\\wsl.localhost\\{}{}",
        distro,
        linux_path.replace('/', "\\")
    )
}

/// GUI アプリから子プロセスを起動するときにコンソールウィンドウを出さない
pub fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

fn decode_wsl_list_output(bytes: &[u8]) -> String {
    // wsl.exe -l の出力は UTF-16LE（BOM 付きの場合もある）
    let is_utf16 = bytes.len() >= 4
        && ((bytes[0] == 0xFF && bytes[1] == 0xFE) || (bytes[1] == 0 && bytes[3] == 0));
    if is_utf16 {
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).to_string()
    }
}

pub fn list_distros() -> Vec<String> {
    let mut cmd = Command::new("wsl.exe");
    cmd.args(["-l", "-q"]);
    no_window(&mut cmd);
    let out = match cmd.output() {
        Ok(o) if o.status.success() => o,
        _ => return Vec::new(),
    };
    decode_wsl_list_output(&out.stdout)
        .lines()
        .map(|l| l.trim().trim_matches('\u{feff}').to_string())
        .filter(|l| !l.is_empty())
        .collect()
}

pub fn wsl_home(distro: &str) -> Option<String> {
    let mut cmd = Command::new("wsl.exe");
    cmd.args(["-d", distro, "--", "sh", "-c", "printf %s \"$HOME\""]);
    no_window(&mut cmd);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let home = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if home.starts_with('/') {
        Some(home)
    } else {
        None
    }
}

/// WSL 側のファイルの権限を 600 にする（Windows 経由で書いた秘密鍵はそのままだと ssh に拒否される）
pub fn chmod600_wsl(unc_path: &str) {
    if let Some(w) = parse_wsl_unc(unc_path) {
        let mut cmd = Command::new("wsl.exe");
        cmd.args(["-d", &w.distro, "--", "chmod", "600", &w.linux]);
        no_window(&mut cmd);
        let _ = cmd.output();
    }
}
