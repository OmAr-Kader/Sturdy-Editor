//! `.log` files and ```` ```log ```` fences: coloured with tailspin (log patterns) and ansi-to-html.
//!
//! Same contract as `highlight.rs`: one html string per source line, no wrapper, so the incremental editor layer,
//! the preview code blocks and the Compare view use it unchanged. A line is coloured on its own (tailspin works
//! line by line and ends every line with a reset), which also makes it trivially incremental.
//!
//! TODO (later, as planned): group repeated/common lines, ignore timestamps when grouping, multi-line entries and
//! filtering by part of a line. They belong here, behind `color_line` / `highlight`.
use crate::highlight::esc;
use std::sync::{Mutex, OnceLock};
use tailspin::{
    config::{
        DateTimeConfig, DurationConfig, EmailConfig, IpV4Config, JsonConfig, KeyValueConfig, KeywordConfig, NumberConfig, PointerConfig, QuoteConfig, UnixPathConfig,
        UnixProcessConfig, UrlConfig, UuidConfig,
    },
    style::{Color, Style},
    Highlighter,
};

fn default_keywords() -> Vec<KeywordConfig> {
    vec![
        // Severity levels. Include common case variants while retaining
        // Tailspin's built-in colors and letting Tailspin perform the matching.
        KeywordConfig { words: vec!["ERROR", "Error", "error"].into_iter().map(|word| word.to_owned()).collect(), style: Style::new().fg(Color::Red) },
        KeywordConfig {
            words: vec!["WARN", "Warn", "warn", "WARNING", "Warning", "warning"].into_iter().map(|word| word.to_owned()).collect(),
            style: Style::new().fg(Color::Yellow),
        },
        KeywordConfig {
            words: vec!["INFO", "Info", "info"].into_iter().map(|word| word.to_owned()).collect(),
            // Tailspin's CLI uses white; cyan stays visible on light HTML backgrounds.
            style: Style::new().fg(Color::Cyan),
        },
        KeywordConfig {
            words: vec!["SUCCESS", "Success", "success", "DEBUG", "Debug", "debug"].into_iter().map(|word| word.to_owned()).collect(),
            style: Style::new().fg(Color::Green),
        },
        KeywordConfig { words: vec!["TRACE", "Trace", "trace"].into_iter().map(|word| word.to_owned()).collect(), style: Style::new().faint() },
        // Common HTTP methods, matching Tailspin's built-in keyword group.
        KeywordConfig { words: vec!["GET".to_owned()], style: Style::new().fg(Color::Black).on(Color::Green) },
        KeywordConfig { words: vec!["POST".to_owned()], style: Style::new().fg(Color::Black).on(Color::Yellow) },
        KeywordConfig { words: vec!["PUT".to_owned(), "PATCH".to_owned()], style: Style::new().fg(Color::Black).on(Color::Magenta) },
        KeywordConfig { words: vec!["DELETE".to_owned()], style: Style::new().fg(Color::Black).on(Color::Red) },
        KeywordConfig { words: vec!["HEAD".to_owned(), "CONNECT".to_owned(), "OPTIONS".to_owned()], style: Style::new().fg(Color::Black).on(Color::Blue) },
        // Boolean/null-like values from Tailspin's built-in group.
        KeywordConfig {
            words: vec!["null", "NULL", "nil", "NIL", "NaN", "undefined", "false", "FALSE"].into_iter().map(|word| word.to_owned()).collect(),
            style: Style::new().fg(Color::Red).italic(),
        },
        KeywordConfig { words: vec!["true".to_owned(), "TRUE".to_owned()], style: Style::new().fg(Color::Green).italic() },
    ]
}

fn build_highlighter() -> Highlighter {
    Highlighter::builder()
        // Same default pattern highlighters and order as Tailspin's library.
        .with_json_highlighter(JsonConfig::default())
        .with_date_time_highlighter(DateTimeConfig::default())
        .with_ip_v4_highlighter(IpV4Config::default())
        .with_url_highlighter(UrlConfig::default())
        .with_email_highlighter(EmailConfig::default())
        .with_unix_path_highlighter(UnixPathConfig::default())
        .with_key_value_highlighter(KeyValueConfig::default())
        .with_uuid_highlighter(UuidConfig::default())
        .with_pointer_highlighter(PointerConfig::default())
        .with_unix_process_highlighter(UnixProcessConfig::default())
        .with_duration_highlighter(DurationConfig::default())
        .with_number_highlighter(NumberConfig::default())
        .with_keyword_highlighters(default_keywords())
        .with_quote_highlighter(QuoteConfig::default())
        .build()
        .expect("Tailspin's default highlighters should build successfully")
}

// Building the highlighter compiles its patterns, so it is built once and shared (colouring jobs run one at a time).
fn highlighter() -> &'static Mutex<Highlighter> {
    static H: OnceLock<Mutex<Highlighter>> = OnceLock::new();
    H.get_or_init(|| Mutex::new(build_highlighter()))
}

/// The text of `ansi` without its `ESC [ ... m` colour codes.
fn strip_ansi(ansi: &str) -> String {
    let mut out = String::with_capacity(ansi.len());
    let mut it = ansi.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\u{1b}' && it.peek() == Some(&'[') {
            for d in it.by_ref() {
                if d.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Tailspin pads a word that has a background colour (` GET `). The editor layer must spell exactly the text that
/// was typed, so those padding spaces are taken out again; every other character and every colour code stays.
/// Returns None when the two texts differ in any other way.
fn realign(ansi: &str, line: &str) -> Option<String> {
    let mut out = String::with_capacity(ansi.len());
    let mut src = line.chars().peekable();
    let chars: Vec<char> = ansi.chars().collect();
    let (mut i, mut bg, mut run_start) = (0usize, false, false);
    while i < chars.len() {
        let c = chars[i];
        if c == '\u{1b}' && chars.get(i + 1) == Some(&'[') {
            let mut j = i + 2;
            let mut params = String::new();
            while j < chars.len() && !chars[j].is_ascii_alphabetic() {
                params.push(chars[j]);
                j += 1;
            }
            let end = (j + 1).min(chars.len());
            out.extend(&chars[i..end]);
            let codes: Vec<&str> = params.split(';').collect();
            let reset = params.is_empty() || codes.iter().any(|c| *c == "0");
            let has_bg = codes.iter().any(|c| c.parse::<u32>().map(|n| (40..=47).contains(&n) || (100..=107).contains(&n)).unwrap_or(false));
            if reset {
                bg = false;
            }
            if has_bg {
                bg = true;
                run_start = true;
            }
            i = end;
            continue;
        }
        let next_is_reset = chars.get(i + 1) == Some(&'\u{1b}');
        let pad = c == ' ' && bg && (run_start || next_is_reset) && src.peek() != Some(&' ') || (c == ' ' && bg && next_is_reset && chars.get(i + 2) == Some(&'[') && chars.get(i + 3) == Some(&'0'));
        run_start = false;
        if pad {
            i += 1;
            continue;
        }
        if src.peek() == Some(&c) {
            out.push(c);
            src.next();
        } else if c == ' ' {
            // a padding space we could not classify: drop it
        } else {
            return None;
        }
        i += 1;
    }
    if src.next().is_some() {
        return None;
    }
    Some(out)
}

/// One log line as html (no wrapper). Anything unexpected falls back to the escaped plain line, so the text is
/// never altered.
pub fn color_line(line: &str, out: &mut String) {
    if line.is_empty() || line.len() > 16 * 1024 || line.contains('\u{1b}') {
        return esc(line, out);
    }
    let ansi = match highlighter().lock() {
        Ok(h) => h.apply(line).into_owned(),
        Err(e) => e.into_inner().apply(line).into_owned(),
    };
    let ansi = if strip_ansi(&ansi) == line {
        ansi
    } else {
        match realign(&ansi, line) {
            Some(a) if strip_ansi(&a) == line => a,
            _ => return esc(line, out),
        }
    };
    match ansi_to_html::convert(&ansi) {
        Ok(html) if !html.contains('\n') => out.push_str(&html),
        _ => esc(line, out),
    }
}

/// Highlights arbitrary log text and returns an HTML <pre><code> block.
pub fn highlight(source: &str) -> String {
    let mut html = String::with_capacity(source.len() * 2);
    for (i, line) in source.split('\n').enumerate() {
        if i > 0 {
            html.push('\n');
        }
        color_line(line, &mut html);
    }
    format!("<pre class=\"log-output\"><code>{html}</code></pre>")
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"WebContent[41271] Couldn't open <private> due to No such file or directory
WebContent[41271] Connection to 'pboard' server had an error: <dictionary: 0x1fa648b60> { count = 1, transaction: 0, voucher = 0x0, contents =
	"XPCErrorDescription" => <string: 0x1fa648ca0> { string cache = 0x0, length = 18, contents = "Connection invalid" }
}
Invalidation reason: Connection init failed at lookup with error 159 - Sandbox restriction
WebContent[41271] CONNECT: Attempt to connect to launchservicesd prohibited because kLSServerConnectionStatusProcessIsDaemonMask is set.
WebContent[41271] send_message_with_reply_sync(): XPC_ERROR_CONNECTION_INVALID for msgID=41271.1 (function=TCCAccessRequest, service=kTCCServiceListenEvent)
WebContent[41271] networkd_settings_read_from_file_locked Sandbox is preventing this process from reading networkd settings file at "/Library/Preferences/com.apple.networkd.plist", please add an exception.
WebContent[41271] AudioComponentPluginMgr.mm:593   reg server remote proxy error Error Domain=NSCocoaErrorDomain Code=4099 "The connection to service named com.apple.audio.AudioComponentRegistrar was invalidated: Connection init failed at lookup with error 1 - Operation not permitted." UserInfo={NSDebugDescription=The connection to service named com.apple.audio.AudioComponentRegistrar was invalidated}
WebContent[41271] Conn 0x0 is not a valid connection ID.
2026-10-19 02:09:50.997 Sturdy Editor[1234:5678] [INFO] GET https://example.com/api?x=1 -> 200 (12.5ms) user@example.com 192.168.1.10
[2026-10-19 02:09:51] ERROR: failed to open /Users/omar/file.txt: No such file or directory (os error 2)
{"level":"warn","ts":1760839790,"msg":"slow query","took":"1.2s","id":"3f2b8c1e-9d4a-4b6e-8f10-2a7c5d9e1b34"}
    at Foo.bar (/app/src/index.js:10:15)
thread 'main' panicked at src/main.rs:12:5: index out of bounds: the len is 3 but the index is 5
"#;

    #[test]
    fn real_log_lines_keep_their_text_and_get_colours() {
        let (mut plain, mut coloured) = (0, 0);
        for line in SAMPLE.lines() {
            let mut out = String::new();
            color_line(line, &mut out);
            if out.contains("style=") {
                coloured += 1;
            } else {
                plain += 1;
                let ansi = highlighter().lock().unwrap().apply(line).into_owned();
                assert_eq!(strip_ansi(&realign(&ansi, line).unwrap_or(ansi.clone())), line);
            }
        }
        assert!(coloured >= 13 && plain <= 1, "coloured {coloured}, plain {plain}");
    }

    #[test]
    fn odd_shapes_fall_back_only_when_they_must() {
        let long_ok = format!("INFO {}", "word ".repeat(2000));
        let cases: Vec<(&str, String)> = vec![
            ("crlf", "2026-10-19 02:09:50 ERROR boom\r".into()),
            ("tabs", "a\tERROR\tb\t12ms\tGET\t/x".into()),
            ("unicode", "INFO caf\u{e9} \u{1f600} \u{4e2d}\u{6587} 12ms GET /x".into()),
            ("only-keyword-padded", "GET".into()),
            ("padded-adjacent", "GET POST PUT DELETE".into()),
            ("padded-start-end", "GET /x HEAD".into()),
            ("ansi", "\u{1b}[31mred\u{1b}[0m text".into()),
            ("html-ish", "ERROR <div class=\"x\">&amp;</div> 'q' \"d\"".into()),
            ("long-ok", long_ok),
            ("empty", String::new()),
            ("spaces", "   ".into()),
            ("leading-space-keyword", "  GET  /x".into()),
            ("double-space-around-keyword", "a  GET  b".into()),
        ];
        for (name, line) in cases {
            let mut out = String::new();
            color_line(&line, &mut out);
            let coloured = out.contains("style=");
            // the text must always survive
            let mut text = String::new();
            let mut tag = false;
            for c in out.chars() {
                match (tag, c) { (false, '<') => tag = true, (true, '>') => tag = false, (false, c) => text.push(c), _ => {} }
            }
            let text = text.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&amp;", "&");
            assert_eq!(text, line, "{name}: text changed");
            let must_colour = !matches!(name, "ansi" | "empty" | "spaces");
            assert_eq!(coloured, must_colour, "{name}: coloured={coloured}");
        }
    }
}
