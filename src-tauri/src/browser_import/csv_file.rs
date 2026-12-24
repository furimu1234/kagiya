//! ブラウザが書き出したCSVの読み取り。列は見出しで探すので、Chrome形式・Firefox形式の両方を扱える

use super::{Entry, Loaded};
use std::path::Path;
use zeroize::Zeroizing;

const MAX_BYTES: u64 = 20 * 1024 * 1024;

pub fn load(path: &Path) -> Result<(&'static str, Loaded), String> {
    let size = std::fs::metadata(path)
        .map_err(|e| format!("CSVを開けません: {e}"))?
        .len();
    if size > MAX_BYTES {
        return Err("CSVが大きすぎます（上限20MB）".to_string());
    }
    let bytes = Zeroizing::new(std::fs::read(path).map_err(|e| format!("CSVを開けません: {e}"))?);
    parse(&bytes)
}

// 解析エラーの詳細には行の内容が含まれうるので、メッセージには載せない
fn parse(bytes: &[u8]) -> Result<(&'static str, Loaded), String> {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    if std::str::from_utf8(bytes).is_err() {
        return Err("CSVの文字コードがUTF-8ではありません".to_string());
    }
    let mut reader = csv::ReaderBuilder::new().flexible(true).from_reader(bytes);
    let headers = reader
        .headers()
        .map_err(|_| "CSVの見出しを読めません".to_string())?
        .clone();
    let column = |name: &str| headers.iter().position(|h| h.trim().eq_ignore_ascii_case(name));
    let (Some(url), Some(username), Some(password)) =
        (column("url"), column("username"), column("password"))
    else {
        return Err("CSVにurl・username・passwordの列がありません".to_string());
    };
    let name = column("name");
    let note = column("note");
    let source = if column("formActionOrigin").is_some() {
        "firefox"
    } else {
        "chrome"
    };

    let mut loaded = Loaded::default();
    for record in reader.records() {
        let Ok(record) = record else {
            loaded.unreadable += 1;
            continue;
        };
        let get = |i: usize| record.get(i).unwrap_or("");
        let entry = Entry::new(
            get(url),
            get(username),
            Zeroizing::new(get(password).to_string()),
            name.map(get).unwrap_or(""),
            note.map(get).unwrap_or(""),
        );
        match entry {
            Some(entry) => loaded.entries.push(entry),
            None => loaded.unreadable += 1,
        }
    }
    Ok((source, loaded))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_chrome_format() {
        let csv = "\u{feff}name,url,username,password,note\r\n\
                   Example,https://example.com/login,user,\"p,\"\"w\",\"line1\nline2\"\r\n\
                   ,https://example.com,user,,\r\n";
        let (source, loaded) = parse(csv.as_bytes()).unwrap();
        assert_eq!(source, "chrome");
        assert_eq!(loaded.entries.len(), 1);
        assert_eq!(loaded.unreadable, 1);
        let e = &loaded.entries[0];
        assert_eq!(e.name, "Example");
        assert_eq!(e.password.as_str(), "p,\"w");
        assert_eq!(e.notes.as_str(), "line1\nline2");
    }

    #[test]
    fn reads_firefox_format() {
        let csv = "\"url\",\"username\",\"password\",\"httpRealm\",\"formActionOrigin\",\"guid\"\n\
                   \"https://example.com\",\"user\",\"secret\",,\"https://example.com\",\"{x}\"\n";
        let (source, loaded) = parse(csv.as_bytes()).unwrap();
        assert_eq!(source, "firefox");
        assert_eq!(loaded.entries[0].name, "example.com");
        assert_eq!(loaded.entries[0].password.as_str(), "secret");
    }

    #[test]
    fn rejects_unrelated_or_non_utf8_files() {
        assert!(parse(b"a,b\n1,2\n").is_err());
        assert!(parse(b"url,username,password\n\x82\xa0,a,b\n").is_err());
    }
}
