use serde::Serialize;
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
        // 日本語などを含むパスで文字の途中を切らないよう get で取り出す
        if normalized
            .get(..prefix.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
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

pub fn decode_wsl_output(bytes: &[u8]) -> String {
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
    decode_wsl_output(&out.stdout)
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

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WslDistro {
    pub name: String,
    pub is_default: bool,
    /// wsl.exe の表示そのまま（Running / Stopped など。表示言語によって変わりうる）
    pub state: String,
    pub version: u32,
}

/// 同じ場所を指す Windows 側と Linux 側のパス
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WslConvertedPath {
    /// ドライブ上のパスなど、特定のディストリビューションに属さない場合は None
    pub distro: Option<String>,
    pub windows_path: String,
    pub linux_path: String,
}

pub fn validate_distro(distro: &str) -> Result<(), String> {
    let bad = |c: char| c.is_control() || "/\\:*?\"<>|".contains(c);
    if distro.trim().is_empty() || distro.starts_with('-') || distro.chars().any(bad) {
        return Err("WSLのディストリビューション名が不正です".to_string());
    }
    Ok(())
}

fn parse_distro_line(line: &str) -> Option<WslDistro> {
    let line = line.trim_matches(|c: char| c == '\u{feff}' || c.is_whitespace());
    let (is_default, line) = match line.strip_prefix('*') {
        Some(rest) => (true, rest.trim_start()),
        None => (false, line),
    };
    // 見出し行は末尾がバージョン番号ではないので、ここで除外される
    let (rest, version) = line.rsplit_once(char::is_whitespace)?;
    let version = version.parse().ok()?;
    let rest = rest.trim_end();
    // 列の間は2つ以上の空白。詰まっている場合は最後の空白で分ける
    let (name, state) = rest
        .split_once("  ")
        .or_else(|| rest.rsplit_once(char::is_whitespace))?;
    Some(WslDistro {
        name: name.trim().to_string(),
        is_default,
        state: state.trim().to_string(),
        version,
    })
}

fn parse_distro_list(text: &str) -> Vec<WslDistro> {
    text.lines().filter_map(parse_distro_line).collect()
}

fn list_distros_verbose() -> Vec<WslDistro> {
    let mut cmd = Command::new("wsl.exe");
    cmd.args(["-l", "-v"]);
    no_window(&mut cmd);
    match cmd.output() {
        Ok(o) if o.status.success() => parse_distro_list(&decode_wsl_output(&o.stdout)),
        _ => Vec::new(),
    }
}

/// /mnt/c/... を C:\... にする
fn mnt_to_windows(linux: &str) -> Option<String> {
    let rest = linux.strip_prefix("/mnt/")?;
    let (drive, tail) = rest.split_once('/').unwrap_or((rest, ""));
    if drive.len() != 1 || !drive.as_bytes()[0].is_ascii_lowercase() {
        return None;
    }
    Some(format!(
        "{}:\\{}",
        drive.to_ascii_uppercase(),
        tail.replace('/', "\\")
    ))
}

/// UNC・Linux絶対パス・Windowsパスのどれからでも、両側のパスを求める。
/// distro は Linux パスがどのディストリビューションのものかを示す
pub fn convert_path(path: &str, distro: Option<&str>) -> Result<WslConvertedPath, String> {
    let path = path.trim().trim_matches('"');
    if let Some(w) = parse_wsl_unc(path) {
        return Ok(WslConvertedPath {
            windows_path: unc_for(&w.distro, &w.linux),
            linux_path: w.linux,
            distro: Some(w.distro),
        });
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
    {
        return Ok(WslConvertedPath {
            distro: None,
            windows_path: path.replace('/', "\\"),
            linux_path: windows_to_wsl_path(path),
        });
    }
    if path.starts_with('/') && !path.starts_with("//") {
        if let Some(windows) = mnt_to_windows(path) {
            return Ok(WslConvertedPath {
                distro: None,
                windows_path: windows,
                linux_path: path.to_string(),
            });
        }
        let distro =
            distro.ok_or_else(|| "WSLのディストリビューションを指定してください".to_string())?;
        validate_distro(distro)?;
        return Ok(WslConvertedPath {
            distro: Some(distro.to_string()),
            windows_path: unc_for(distro, path),
            linux_path: path.to_string(),
        });
    }
    Err("変換できないパスです。絶対パスを指定してください".to_string())
}

fn convert_path_inner(path: &str, distro: Option<String>) -> Result<WslConvertedPath, String> {
    let distro = distro.filter(|d| !d.trim().is_empty());
    match convert_path(path, distro.as_deref()) {
        // Linuxパスだけが渡された場合は既定のディストリビューションとみなす
        Err(e) if distro.is_none() => {
            match list_distros_verbose().into_iter().find(|d| d.is_default) {
                Some(d) => convert_path(path, Some(&d.name)),
                None => Err(e),
            }
        }
        result => result,
    }
}

#[tauri::command]
pub async fn wsl_list_distros() -> Result<Vec<WslDistro>, String> {
    tauri::async_runtime::spawn_blocking(list_distros_verbose)
        .await
        .map_err(|e| format!("WSLの操作に失敗しました: {e}"))
}

#[tauri::command]
pub async fn wsl_convert_path(
    path: String,
    distro: Option<String>,
) -> Result<WslConvertedPath, String> {
    tauri::async_runtime::spawn_blocking(move || convert_path_inner(&path, distro))
        .await
        .map_err(|e| format!("WSLの操作に失敗しました: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_utf16_distro_list() {
        let text = [
            "  NAME            STATE           VERSION",
            "* Ubuntu          Running         2",
            "  My Distro       停止            1",
            "",
        ]
        .join("\r\n");
        let expected = vec![
            WslDistro {
                name: "Ubuntu".to_string(),
                is_default: true,
                state: "Running".to_string(),
                version: 2,
            },
            WslDistro {
                name: "My Distro".to_string(),
                is_default: false,
                state: "停止".to_string(),
                version: 1,
            },
        ];
        for bom in ["", "\u{feff}"] {
            let bytes: Vec<u8> = format!("{bom}{text}")
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect();
            assert_eq!(parse_distro_list(&decode_wsl_output(&bytes)), expected);
        }
        assert!(parse_distro_list("").is_empty());
    }

    #[test]
    fn converts_paths_both_ways() {
        let unc = r"\\wsl.localhost\Ubuntu\home\you\.ssh";
        for input in [unc, r"\\wsl$\Ubuntu\home\you\.ssh", "/home/you/.ssh"] {
            let c = convert_path(input, Some("Ubuntu")).unwrap();
            assert_eq!(c.distro.as_deref(), Some("Ubuntu"));
            assert_eq!(c.windows_path, unc);
            assert_eq!(c.linux_path, "/home/you/.ssh");
        }
        for input in [
            r"C:\Users\you\a b",
            "C:/Users/you/a b",
            "/mnt/c/Users/you/a b",
        ] {
            let c = convert_path(input, None).unwrap();
            assert_eq!(c.distro, None);
            assert_eq!(c.windows_path, r"C:\Users\you\a b");
            assert_eq!(c.linux_path, "/mnt/c/Users/you/a b");
        }
        assert_eq!(convert_path("/mnt/c", None).unwrap().windows_path, r"C:\");
        let c = convert_path("/mnt/data/x", Some("Ubuntu")).unwrap();
        assert_eq!(c.windows_path, r"\\wsl.localhost\Ubuntu\mnt\data\x");
    }

    #[test]
    fn rejects_unconvertible_paths() {
        for bad in [
            "",
            "relative/path",
            r"\\server\share",
            "/home/you",
            "あいうえおかきくけこ",
        ] {
            assert!(convert_path(bad, None).is_err(), "{bad}");
        }
    }
}
