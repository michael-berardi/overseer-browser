// Bounded JSON framing and protocol validation for the local browser bridge.
use serde_json::{json, Value};

pub const MAX_FRAME_BYTES: i64 = 1048576;
pub const MAX_ERROR_CODE: usize = 96;
pub const MAX_ERROR_TEXT: usize = 4096;
pub const EXTENSION_ID: &str = "iabfdeokmilpklblkgccpjlekchfjcno";
pub const NATIVE_HOST_NAME: &str = "com.paretocybernetics.overseer_browser";

pub fn charset(value: &str, extra: &str, max: usize) -> bool {
    if value.is_empty() || value.len() > max { return false; }
    for c in value.chars() {
        if !(c.is_ascii_alphanumeric() || extra.contains(c)) { return false; }
    }
    true
}
pub fn valid_id(value: &str) -> bool { charset(value, "_.:-", 128) }
pub fn valid_command(value: &str) -> bool { charset(value, "_.:/-", 96) }
pub fn hex64(value: &str) -> bool {
    if value.len() != 64 { return false; }
    for c in value.chars() { if !"0123456789abcdef".contains(c) { return false; } }
    true
}
pub fn update_action(value: &str) -> bool {
    matches!(value, "status" | "check" | "install" | "skip" | "auto_on" | "auto_off" | "checks_on" | "checks_off")
}

// Text of a string member, "" when it is absent or not a string.
pub fn text(v: &Value, key: &str) -> String {
    match v.get(key) { Some(x) => match x.as_str() { Some(s) => s.to_string(), None => String::new() }, None => String::new() }
}
pub fn is_text(v: &Value, key: &str) -> bool {
    match v.get(key) { Some(x) => x.is_string(), None => false }
}
pub fn flag(v: &Value, key: &str) -> Option<bool> {
    match v.get(key) { Some(x) => x.as_bool(), None => None }
}
pub fn int(v: &Value, key: &str) -> Option<i64> {
    match v.get(key) { Some(x) => x.as_i64(), None => None }
}
pub fn has(v: &Value, key: &str) -> bool { v.get(key).is_some() }
pub fn keys_within(v: &Value, allowed: &str) -> bool {
    match v.as_object() {
        Some(map) => {
            let wanted: Vec<String> = allowed.split(" ").map(|s| s.to_string()).collect();
            for (k, _) in map.iter() { if !wanted.contains(k) { return false; } }
            true
        }
        None => false,
    }
}

pub fn put(v: &mut Value, key: &str, value: Value) {
    if let Some(map) = v.as_object_mut() { map.insert(key.to_string(), value); }
}

pub fn encode_frame(value: &Value, little: bool) -> Result<Vec<u8>, String> {
    if !value.is_object() { return Err("frame must be a JSON object".to_string()); }
    let payload = value.to_string();
    let size = payload.len() as i64;
    if size == 0 || size > MAX_FRAME_BYTES { return Err("frame exceeds maximum size".to_string()); }
    let mut out: Vec<u8> = Vec::new();
    for i in 0..4 {
        let shift: i64 = if little { i } else { 3 - i };
        let mut n = size;
        for _ in 0..shift { n = n / 256; }
        out.push((n % 256) as u8);
    }
    for b in payload.as_bytes() { out.push(*b); }
    Ok(out)
}

pub fn frame_length(header: &Vec<u8>, little: bool) -> Result<i64, String> {
    if header.len() != 4 { return Err("truncated frame".to_string()); }
    let mut size: i64 = 0;
    for i in 0..4 {
        let at: usize = if little { 3 - i } else { i };
        size = size * 256 + header[at] as i64;
    }
    if size == 0 || size > MAX_FRAME_BYTES { return Err("invalid frame length".to_string()); }
    Ok(size)
}

pub fn decode_payload(payload: &Vec<u8>) -> Result<Value, String> {
    let bad = "frame payload is not valid UTF-8 JSON".to_string();
    let text = match String::from_utf8(payload.clone()) { Ok(t) => t, Err(_) => return Err(bad) };
    let value = match serde_json::from_str::<Value>(&text) { Ok(v) => v, Err(_) => return Err(bad) };
    if !value.is_object() { return Err("frame must be a JSON object".to_string()); }
    Ok(value)
}

// Equal-length comparison that does not stop at the first difference.
pub fn same_secret(a: &str, b: &str) -> bool {
    std::crypto::sha256::str(a) == std::crypto::sha256::str(b)
}

// A CLI request without its authentication token.
pub fn validate_request(message: &Value, token: &str) -> Result<Value, String> {
    if !message.is_object() { return Err("request must be an object".to_string()); }
    if int(message, "version") != Some(1) || text(message, "kind") != "request" {
        return Err("unsupported request version or kind".to_string());
    }
    let request_id = text(message, "request_id");
    let command = text(message, "command");
    let params = match message.get("params") { Some(p) => p.clone(), None => json!({}) };
    if !valid_id(&request_id) { return Err("invalid request_id".to_string()); }
    if !valid_command(&command) { return Err("invalid command".to_string()); }
    if !params.is_object() { return Err("params must be an object".to_string()); }
    let session = text(message, "session_key");
    if has(message, "session_key") && !valid_id(&session) { return Err("invalid session_key".to_string()); }
    if command == "dom.query" {
        if session.is_empty() { return Err("dom.query requires an owned session_key".to_string()); }
        if !has(&params, "query") || !keys_within(&params, "query tab_id") {
            return Err("dom.query requires query and optional tab_id only".to_string());
        }
        if has(&params, "tab_id") {
            match int(&params, "tab_id") {
                Some(n) => { if n < 0 { return Err("invalid dom.query tab_id".to_string()); } }
                None => return Err("invalid dom.query tab_id".to_string()),
            }
        }
        if crate::domq::validate_query(&params["query"]).is_err() { return Err("invalid dom.query payload".to_string()); }
    }
    if !token.is_empty() {
        if !is_text(message, "token") || !same_secret(&text(message, "token"), token) {
            return Err("authentication failed".to_string());
        }
    }
    let mut clean = json!({"version": 1, "kind": "request", "request_id": request_id, "command": command, "params": params});
    if has(message, "session_key") { put(&mut clean, "session_key", json!(session)); }
    Ok(clean)
}

fn within(v: &Value, key: &str, max: usize) -> bool {
    let t = text(v, key);
    !t.is_empty() && t.chars().count() <= max
}

pub fn valid_error(value: &Value) -> Result<(), String> {
    if !value.is_object() { return Err("extension error must be an object".to_string()); }
    if !within(value, "code", MAX_ERROR_CODE) { return Err("invalid extension error code".to_string()); }
    if !within(value, "message", MAX_ERROR_TEXT) { return Err("invalid extension error message".to_string()); }
    for field in ["reason", "fallback"] {
        if let Some(c) = value.get(field) {
            if !c.is_null() && (!c.is_string() || text(value, field).chars().count() > MAX_ERROR_TEXT) {
                return Err(format!("invalid extension error {}", field));
            }
        }
    }
    Ok(())
}

pub fn validate_meeting_payload(payload: &Value) -> Result<Value, String> {
    if !payload.is_object() { return Err("meeting payload must be an object".to_string()); }
    if int(payload, "version") != Some(1) { return Err("unsupported meeting payload version".to_string()); }
    let id = text(payload, "detection_id");
    let provider = text(payload, "provider");
    let key = text(payload, "meeting_key");
    if !valid_id(&id) { return Err("invalid detection_id".to_string()); }
    if provider != "google_meet" && provider != "zoom" { return Err("unsupported meeting provider".to_string()); }
    if !hex64(&key) { return Err("invalid opaque meeting key".to_string()); }
    let at = match int(payload, "detected_at_ms") { Some(n) => n, None => -1 };
    if at < 0 { return Err("invalid detection timestamp".to_string()); }
    Ok(json!({"version": 1, "detection_id": id, "provider": provider, "meeting_key": key, "detected_at_ms": at}))
}

pub fn validate_extension_message(message: &Value) -> Result<Value, String> {
    if !message.is_object() || int(message, "version") != Some(1) { return Err("unsupported extension message".to_string()); }
    let kind = text(message, "kind");
    if kind == "handshake" || kind == "hello" {
        if let Some(id) = message.get("extension_id") {
            if !id.is_null() && text(message, "extension_id") != EXTENSION_ID { return Err("extension identity mismatch".to_string()); }
        }
        return Ok(message.clone());
    }
    if kind == "response" {
        if !valid_id(&text(message, "request_id")) { return Err("invalid response request_id".to_string()); }
        if flag(message, "ok").is_none() { return Err("response ok must be boolean".to_string()); }
        if let Some(e) = message.get("error") { if !e.is_null() { valid_error(e)?; } }
        return Ok(message.clone());
    }
    if kind == "update_check" {
        let id = text(message, "request_id");
        if !valid_id(&id) { return Err("invalid update check request_id".to_string()); }
        let action = if has(message, "action") { text(message, "action") } else { "status".to_string() };
        if !update_action(&action) { return Err("invalid update check action".to_string()); }
        return Ok(json!({"version": 1, "kind": "update_check", "request_id": id, "action": action}));
    }
    if kind == "meeting_detected" {
        validate_meeting_payload(&message["payload"])?;
        return Ok(message.clone());
    }
    Err("unsupported extension message kind".to_string())
}

// The bounded reply of the optional local meeting adapter.
pub fn validate_meeting_response(response: &Value, expected: &str) -> Result<bool, String> {
    if !valid_id(expected) { return Err("invalid expected meeting request_id".to_string()); }
    if !response.is_object() || int(response, "version") != Some(1) { return Err("unsupported meeting response version".to_string()); }
    let id = text(response, "requestId");
    if !valid_id(&id) { return Err("invalid meeting response requestId".to_string()); }
    if id != expected { return Err("meeting response requestId mismatch".to_string()); }
    let ok = match flag(response, "ok") { Some(b) => b, None => return Err("meeting response ok must be boolean".to_string()) };
    let state = text(response, "state");
    if state.is_empty() || state.chars().count() > 128 { return Err("invalid meeting response state".to_string()); }
    Ok(ok)
}

pub fn failure(code: &str, message: &str) -> Value {
    json!({"ok": false, "error": {"code": code, "message": message}})
}

#[test]
fn frames_keep_their_byte_order() {
    let v = json!({"a": 1});
    let big = encode_frame(&v, false).unwrap();
    let little = encode_frame(&v, true).unwrap();
    assert_eq!(big[3], 7);
    assert_eq!(little[0], 7);
    assert_eq!(frame_length(&vec![0, 0, 0, 7], false).unwrap(), 7);
    assert!(frame_length(&vec![0, 0, 0, 0], false).is_err());
    assert!(frame_length(&vec![127, 0, 0, 0], false).is_err());
    assert!(decode_payload(&b"[1]".to_vec()).is_err());
}

#[test]
fn requests_are_validated_and_lose_their_token() {
    let ok = json!({"version": 1, "kind": "request", "request_id": "a", "command": "health.status", "token": "t", "extra": 1});
    let clean = validate_request(&ok, "t").unwrap();
    assert!(!has(&clean, "token") && !has(&clean, "extra"));
    assert_eq!(validate_request(&ok, "other").unwrap_err(), "authentication failed");
    let bad = json!({"version": true, "kind": "request", "request_id": "a", "command": "x"});
    assert!(validate_request(&bad, "").is_err());
    let dom = json!({"version": 1, "kind": "request", "request_id": "a", "command": "dom.query", "params": {}});
    assert!(validate_request(&dom, "").is_err());
}

#[test]
fn extension_messages() {
    assert!(validate_extension_message(&json!({"version": 1, "kind": "hello"})).is_ok());
    assert!(validate_extension_message(&json!({"version": 1, "kind": "hello", "extension_id": "x"})).is_err());
    assert!(validate_extension_message(&json!({"version": 1, "kind": "update_check", "request_id": "u", "action": "rm"})).is_err());
    let meeting = json!({"version": 1, "detection_id": "d", "provider": "zoom", "meeting_key": std::crypto::sha256::str("m"), "detected_at_ms": 1, "url": "x"});
    let clean = validate_meeting_payload(&meeting).unwrap();
    assert!(!has(&clean, "url"));
    assert!(validate_meeting_response(&json!({"version": 1, "requestId": "d", "ok": true, "state": "s"}), "d").unwrap());
}
