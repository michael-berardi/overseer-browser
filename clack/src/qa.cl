// CLI-before-RPC QA policy: navigation to owned sites is marked as internal traffic. Ownership of a
// tab comes only from scoped extension responses; the raw wire command is unchanged.
use serde_json::{json, Value};
use crate::sys;
use crate::protocol;
use crate::errors::{CliError, fail};

const MARKER_KEY: &str = "overseer_internal";
const MARKER_PAIR: &str = "overseer_internal=1";

pub fn owned_host(host: &str) -> bool {
    let h = if host.starts_with("www.") { host[4..].to_string() } else { host.to_string() };
    for i in 1..47 { if h == format!("site-{}.example", i) { return true; } }
    false
}

fn http_prefix(url: &str) -> usize {
    let lower = url.to_lowercase();
    if lower.starts_with("http://") { 7 } else if lower.starts_with("https://") { 8 } else { 0 }
}
fn unclean(url: &str) -> bool {
    for c in url.chars() { let n = c as u32; if n <= 32 || n == 127 || c == '\\' { return true; } }
    false
}

// The host name of an http(s) URL, None when the authority or port is malformed.
pub fn hostname(url: &str) -> Option<String> {
    let start = http_prefix(url);
    if start == 0 { return None; }
    let mut authority = String::new();
    for c in url[start..].chars() { if c == '/' || c == '?' || c == '#' { break; } authority.push(c); }
    if let Some(at) = authority.rfind("@") { authority = authority[at + 1..].to_string(); }
    let mut host = authority.clone();
    let mut port = String::new();
    if authority.starts_with("[") {
        let end = authority.find("]")?;
        host = authority[1..end].to_string();
        let rest = authority[end + 1..].to_string();
        if rest.starts_with(":") { port = rest[1..].to_string(); } else if !rest.is_empty() { return None; }
    } else if authority.contains("[") || authority.contains("]") {
        return None;
    } else if let Some(colon) = authority.find(":") {
        host = authority[..colon].to_string();
        port = authority[colon + 1..].to_string();
    }
    if !port.is_empty() {
        for c in port.chars() { if !c.is_ascii_digit() { return None; } }
        if port.len() > 5 || port.parse::<i64>().unwrap_or(70000) > 65535 { return None; }
    }
    Some(host.to_lowercase())
}

pub fn is_owned_url(url: &str) -> bool {
    if http_prefix(url) == 0 || unclean(url) { return false; }
    match hostname(url) { Some(h) => owned_host(&h), None => false }
}

fn hex_value(b: u8) -> i64 {
    if b >= b'0' && b <= b'9' { (b - b'0') as i64 } else if b >= b'a' && b <= b'f' { (b - b'a') as i64 + 10 } else if b >= b'A' && b <= b'F' { (b - b'A') as i64 + 10 } else { -1 }
}
fn unquote_plus(s: &str) -> String {
    let bytes: Vec<u8> = s.as_bytes().to_vec();
    let mut out: Vec<u8> = Vec::new();
    let mut i: usize = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() && hex_value(bytes[i + 1]) >= 0 && hex_value(bytes[i + 2]) >= 0 {
            out.push((hex_value(bytes[i + 1]) * 16 + hex_value(bytes[i + 2])) as u8);
            i += 3;
        } else {
            out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

// Replaces every spelling of the marker key with one canonical pair; other bytes are kept.
pub fn mark_owned_url(url: &str) -> String {
    if !is_owned_url(url) { return url.to_string(); }
    let mut document = url.to_string();
    let mut fragment = String::new();
    if let Some(i) = url.find("#") { document = url[..i].to_string(); fragment = url[i..].to_string(); }
    let marked = match document.find("?") {
        None => format!("{}?{}", document, MARKER_PAIR),
        Some(q) => {
            let base = document[..q].to_string();
            let mut query = document[q + 1..].to_string();
            let mut pairs: Vec<String> = Vec::new();
            let mut found = false;
            for pair in query.split("&") {
                let key = match pair.find("=") { Some(e) => pair[..e].to_string(), None => pair.to_string() };
                if unquote_plus(&key) == MARKER_KEY {
                    if !found { pairs.push(MARKER_PAIR.to_string()); }
                    found = true;
                } else {
                    pairs.push(pair.to_string());
                }
            }
            if found {
                query = pairs.join("&");
            } else if query.is_empty() {
                query = MARKER_PAIR.to_string();
            } else {
                query = format!("{}&{}", query, MARKER_PAIR);
            }
            format!("{}?{}", base, query)
        }
    };
    format!("{}{}", marked, fragment)
}

// HTTP(S) syntax the browser's parser can reinterpret.
pub fn ambiguous(url: &str) -> bool {
    let chars: Vec<char> = url.chars().collect();
    let mut a: usize = 0;
    let mut b: usize = chars.len();
    while a < b && chars[a] as u32 <= 32 { a += 1; }
    while b > a && chars[b - 1] as u32 <= 32 { b -= 1; }
    let mut candidate = String::new();
    for i in a..b { if chars[i] != '\t' && chars[i] != '\n' && chars[i] != '\r' { candidate.push(chars[i]); } }
    let lower = candidate.to_lowercase();
    if !lower.starts_with("http:") && !lower.starts_with("https:") { return false; }
    let start = http_prefix(url);
    if start == 0 || url.len() == start || url[start..].starts_with("/") || unclean(url) { return true; }
    match hostname(url) {
        Some(host) => {
            if host.is_empty() || host.contains("%") { return true; }
            for c in host.chars() { if !c.is_ascii() { return true; } }
            false
        }
        None => true,
    }
}

fn unverified(message: &str) -> CliError { fail("qa_scope_unverified", message) }

fn positive(v: &Value) -> i64 { match v.as_i64() { Some(n) => if n > 0 { n } else { 0 }, None => 0 } }

fn ids(v: &Value) -> Option<Vec<i64>> {
    let mut out: Vec<i64> = Vec::new();
    for x in v.as_array()? { let n = positive(x); if n == 0 { return None; } out.push(n); }
    Some(out)
}

pub struct Scope { pub session_key: String, pub deadline: i64, loaded: bool, window: i64, selected: i64, borrowed: Vec<i64>, tabs: Value }

pub fn scope(session_key: &str, timeout_ms: i64) -> Scope {
    Scope { session_key: session_key.to_string(), deadline: sys::mono_ms() + timeout_ms, loaded: false, window: 0, selected: 0, borrowed: Vec::new(), tabs: Value::Null }
}

impl Scope {
    fn remaining(&self) -> Result<i64, CliError> {
        let left = self.deadline - sys::mono_ms();
        if left <= 0 { return Err(unverified("QA scope verification exceeded the command timeout.")); }
        Ok(left)
    }

    // One invocation's uncached, read-only proof; it never selects or borrows tabs.
    fn load(&mut self) -> Result<(), CliError> {
        if self.loaded { return Ok(()); }
        let first = self.remaining()?;
        let summaries = crate::cli::request_once("sessions.list", &json!({}), first, "", &self.session_key)?;
        let second = self.remaining()?;
        let tabs = crate::cli::request_once("tabs.list", &json!({}), second, "", &self.session_key)?;
        if protocol::flag(&summaries, "ok") != Some(true) || protocol::flag(&tabs, "ok") != Some(true) || !summaries["result"].is_array() || !tabs["result"].is_array() {
            return Err(unverified("Owned navigation requires verified session/window and tab scope."));
        }
        let key = if self.session_key.is_empty() { "default".to_string() } else { self.session_key.clone() };
        let mut matches: Vec<Value> = Vec::new();
        if let Some(list) = summaries["result"].as_array() {
            for s in list { if s.is_object() && protocol::text(s, "sessionKey") == key { matches.push(s.clone()); } }
        }
        if matches.len() != 1 { return Err(unverified("No unique extension-confirmed session scope for navigation.")); }
        let session = matches[0].clone();
        let window = positive(&session["agentWindowId"]);
        let owned = ids(&session["ownedTabIds"]);
        let borrowed = ids(&session["borrowedTabIds"]);
        if window == 0 || owned.is_none() || borrowed.is_none() { return Err(unverified("Extension did not report a complete agent-window scope.")); }
        self.window = window;
        self.borrowed = borrowed.unwrap();
        self.selected = positive(&session["selectedTabId"]);
        self.tabs = tabs["result"].clone();
        self.loaded = true;
        Ok(())
    }

    // The tab a navigation reaches and whether this session owns it.
    fn target(&mut self, params: &Value) -> Result<(i64, bool), CliError> {
        self.load()?;
        let mut tab = positive(&params["tab_id"]);
        let mut tabs: Vec<Value> = Vec::new();
        if let Some(list) = self.tabs.as_array() { for t in list { if t.is_object() { tabs.push(t.clone()); } } }
        if !protocol::has(params, "tab_id") {
            if self.selected != 0 && self.borrowed.contains(&self.selected) {
                tab = self.selected;
            } else {
                let mut active: Vec<i64> = Vec::new();
                for t in &tabs { if positive(&t["windowId"]) == self.window && protocol::flag(t, "active") == Some(true) { active.push(positive(&t["id"])); } }
                if active.len() == 1 { tab = active[0]; } else if self.selected != 0 { tab = self.selected; }
            }
        }
        if tab == 0 { return Err(unverified("Navigation target is ambiguous; use an owned --tab-id.")); }
        let mut matches: Vec<Value> = Vec::new();
        for t in &tabs { if positive(&t["id"]) == tab { matches.push(t.clone()); } }
        if matches.len() != 1 { return Err(unverified("Navigation target is not present in this session's tab list.")); }
        if self.borrowed.contains(&tab) { return Ok((tab, false)); }
        if positive(&matches[0]["windowId"]) != self.window { return Err(unverified("Navigation target is not in the verified Agent Window.")); }
        Ok((tab, true))
    }

    fn prepare_one(&mut self, command: &str, values: &Value, changed: bool) -> Result<Value, CliError> {
        if command != "navigate" && command != "tabs.create" { return Ok(values.clone()); }
        let url = protocol::text(values, "url");
        if ambiguous(&url) { return Err(unverified("Ambiguous HTTP(S) URL syntax; use a canonical ASCII hostname URL.")); }
        if !is_owned_url(&url) { return Ok(values.clone()); }
        let mut out = values.clone();
        if command == "navigate" {
            if changed && !protocol::has(values, "tab_id") { return Err(unverified("Scope-changing batches require explicit owned tab_id for navigation.")); }
            let target = self.target(values)?;
            // Selection can change after the proof, so borrowed targets are pinned too.
            protocol::put(&mut out, "tab_id", json!(target.0));
            if !target.1 { return Ok(out); }
        }
        protocol::put(&mut out, "url", json!(mark_owned_url(&url)));
        Ok(out)
    }

    // Call after option validation and before the RPC.
    pub fn prepare(&mut self, command: &str, params: &Value) -> Result<Value, CliError> {
        if command != "batch" { return self.prepare_one(command, params, false); }
        let actions = match params["actions"].as_array() { Some(a) => a, None => return Ok(params.clone()) };
        let mut result: Vec<Value> = Vec::new();
        let mut changed = false;
        for action in actions {
            let cmd = protocol::text(action, "command");
            let values = match action.get("params") { Some(v) => v.clone(), None => json!({}) };
            let updated = self.prepare_one(&cmd, &values, changed)?;
            let mut next = action.clone();
            if updated.to_string() != values.to_string() { protocol::put(&mut next, "params", updated); }
            result.push(next);
            // Page actions can open or select a tab, so later targets are not guessed.
            if matches!(cmd.as_str(), "tabs.create" | "tabs.select" | "tabs.close" | "tabs.return" | "click" | "press" | "evaluate") { changed = true; }
        }
        let mut out = params.clone();
        protocol::put(&mut out, "actions", json!(result));
        if crate::commands::batch_request_bytes(&out) > crate::commands::MAX_EXTENSION_REQUEST_BYTES {
            return Err(fail("usage", "marked batch request exceeds the request bound"));
        }
        Ok(out)
    }
}

#[test]
fn owned_urls_are_marked_once() {
    assert!(is_owned_url("https://www.site-1.example/a"));
    assert!(!is_owned_url("https://site-1.example.other/"));
    assert!(!is_owned_url("https://site-47.example/"));
    assert_eq!(mark_owned_url("https://site-1.example/a#f"), "https://site-1.example/a?overseer_internal=1#f");
    assert_eq!(mark_owned_url("https://site-1.example/?a=%20&overseer%5Finternal=0&overseer_internal=2"), "https://site-1.example/?a=%20&overseer_internal=1");
    assert_eq!(mark_owned_url("https://site-1.example/?a=1&"), "https://site-1.example/?a=1&&overseer_internal=1");
}

#[test]
fn ambiguous_urls_are_refused() {
    assert!(ambiguous("http:site-1.example"));
    assert!(ambiguous("https:///x"));
    assert!(ambiguous(" https://site-1.example"));
    assert!(ambiguous("https://site%2d1.example"));
    assert!(ambiguous("https://exa mple.com"));
    assert!(!ambiguous("https://example.com/a"));
    assert!(!ambiguous("about:blank"));
}
