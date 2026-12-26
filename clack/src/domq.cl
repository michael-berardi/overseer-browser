// Bounded, read-only DOM queries over the fixed session-owned dom.query command.
use serde_json::{json, Value};

const LOCATORS: &str = "css text role label placeholder testid";

fn get_query(q: &str) -> bool { matches!(q, "text" | "html" | "value" | "attribute" | "count" | "box" | "computedstyles") }
fn is_state(q: &str) -> bool { matches!(q, "visible" | "enabled" | "checked" | "editable" | "attached") }

// Duplicate keys of the top object, which the JSON reader would silently merge.
fn duplicate_keys(source: &str) -> bool {
    let chars: Vec<char> = source.chars().collect();
    let mut seen: Vec<String> = Vec::new();
    let mut i: usize = 0;
    let mut depth: i64 = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '"' {
            let start = i;
            i += 1;
            while i < chars.len() && chars[i] != '"' { if chars[i] == '\\' { i += 2; } else { i += 1; } }
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_whitespace() { j += 1; }
            if depth == 1 && j < chars.len() && chars[j] == ':' && i < chars.len() {
                let mut literal = String::new();
                for k in start..i + 1 { literal.push(chars[k]); }
                let key = match serde_json::from_str::<String>(&literal) { Ok(s) => s, Err(_) => literal };
                if seen.contains(&key) { return true; }
                seen.push(key);
            }
        } else if c == '{' || c == '[' {
            depth += 1;
        } else if c == '}' || c == ']' {
            depth -= 1;
        }
        i += 1;
    }
    false
}

fn check_locator(locator: &Value) -> Result<(), String> {
    if !locator.is_object() || !crate::protocol::keys_within(locator, "css text role label placeholder testid name nth first last") {
        return Err("Unsupported locator key/scope; frames and closed roots are not supported.".to_string());
    }
    let mut kinds = 0;
    for key in LOCATORS.split(" ") { if locator.get(key).is_some() { kinds += 1; } }
    if kinds != 1 { return Err("Use exactly one of css, text, role, label, placeholder, testid.".to_string()); }
    for key in "css text role label placeholder testid name".split(" ") {
        if let Some(v) = locator.get(key) {
            match v.as_str() {
                Some(s) => { if s.chars().count() > 1024 { return Err("Locator strings must be at most 1024 characters.".to_string()); } }
                None => return Err("Locator strings must be at most 1024 characters.".to_string()),
            }
        }
    }
    for key in ["css", "role"] {
        if let Some(v) = locator.get(key) { if v.as_str() == Some("") { return Err("CSS and role cannot be empty.".to_string()); } }
    }
    if locator.get("name").is_some() && locator.get("role").is_none() { return Err("name requires role.".to_string()); }
    let mut picks = 0;
    for key in ["nth", "first", "last"] { if locator.get(key).is_some() { picks += 1; } }
    if picks > 1 { return Err("Choose only one of nth, first, last.".to_string()); }
    if let Some(v) = locator.get("nth") {
        let n = match v.as_i64() { Some(n) => n, None => -1 };
        if n < 0 || n >= 500 { return Err("nth must be an integer from 0 to 499.".to_string()); }
    }
    for key in ["first", "last"] {
        if let Some(v) = locator.get(key) { if v.as_bool() != Some(true) { return Err("first/last must be true.".to_string()); } }
    }
    Ok(())
}

fn check(action: &str, query: &str, locator: &Value, names: &Vec<String>) -> Result<(), String> {
    check_locator(locator)?;
    if action == "get" && !get_query(query) { return Err("Unknown get query.".to_string()); }
    if action == "is" && !is_state(query) { return Err("Unknown is state (use visible, enabled, checked, editable, attached).".to_string()); }
    if action == "get" && (query == "attribute" || query == "computedstyles") {
        let most: usize = if query == "attribute" { 1 } else { 32 };
        let mut ok = !names.is_empty() && names.len() <= most;
        for n in names { if n.is_empty() || n.chars().count() > 128 { ok = false; } }
        if !ok { return Err("attribute needs one name; computedstyles needs 1..32 property names (1..128 characters).".to_string()); }
    } else if !names.is_empty() {
        return Err("Unexpected trailing arguments.".to_string());
    }
    Ok(())
}

pub fn parse(args: &Vec<String>) -> Result<Value, String> {
    let usage = "dom find LOCATOR | get QUERY LOCATOR [NAMES...] | is STATE LOCATOR".to_string();
    let mut total: usize = 0;
    for a in args { total += a.len(); }
    if total > 4096 { return Err("DOM arguments exceed 4096 UTF-8 bytes.".to_string()); }
    if args.is_empty() { return Err(usage); }
    let action = args[0].clone();
    if action != "find" && action != "get" && action != "is" { return Err(usage); }
    let query = if action != "find" && args.len() > 1 { args[1].clone() } else { String::new() };
    let index: usize = if action == "find" { 1 } else { 2 };
    if args.len() <= index { return Err("A JSON locator object is required.".to_string()); }
    let source = args[index].clone();
    let locator = match serde_json::from_str::<Value>(&source) { Ok(v) => v, Err(e) => return Err(format!("{}", e)) };
    if duplicate_keys(&source) { return Err("Duplicate locator key.".to_string()); }
    let mut names: Vec<String> = Vec::new();
    for i in index + 1..args.len() { names.push(args[i].clone()); }
    check(&action, &query, &locator, &names)?;
    let q = if action == "find" { Value::Null } else { json!(query) };
    Ok(json!({"action": action, "query": q, "locator": locator, "names": names}))
}

// Wire data: exactly these four members, never executable source.
pub fn validate_query(data: &Value) -> Result<(), String> {
    if !data.is_object() || !crate::protocol::keys_within(data, "action query locator names") || data.as_object().unwrap().len() != 4 {
        return Err("Invalid DOM query fields.".to_string());
    }
    let mut names: Vec<String> = Vec::new();
    match data["names"].as_array() {
        Some(list) => for n in list { match n.as_str() { Some(s) => names.push(s.to_string()), None => return Err("Invalid DOM query names.".to_string()) } },
        None => return Err("Invalid DOM query names.".to_string()),
    }
    let action = crate::protocol::text(data, "action");
    if action != "find" && action != "get" && action != "is" { return Err("Invalid DOM query action.".to_string()); }
    if action == "find" && !data["query"].is_null() { return Err("find query must be null.".to_string()); }
    let query = crate::protocol::text(data, "query");
    check(&action, &query, &data["locator"], &names)?;
    let mut total = data["locator"].to_string().len() + action.len() + query.len();
    for n in &names { total += n.len(); }
    if total > 4096 { return Err("DOM arguments exceed 4096 UTF-8 bytes.".to_string()); }
    Ok(())
}

#[test]
fn locators_are_bounded() {
    let args = |parts: &str| parts.split(" ").map(|s| s.to_string()).collect::<Vec<String>>();
    let q = parse(&args("find {\"css\":\"a\"}")).unwrap();
    assert!(validate_query(&q).is_ok());
    assert!(parse(&args("find {\"css\":\"a\",\"css\":\"b\"}")).is_err());
    assert!(parse(&args("find {\"css\":\"a\",\"text\":\"b\"}")).is_err());
    assert!(parse(&args("find {\"css\":\"a\",\"nth\":500}")).is_err());
    assert!(parse(&args("get attribute {\"css\":\"a\"} href")).is_ok());
    assert!(parse(&args("get attribute {\"css\":\"a\"}")).is_err());
    assert!(parse(&args("is focused {\"css\":\"a\"}")).is_err());
}
