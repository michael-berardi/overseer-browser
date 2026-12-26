// Friendly CLI paths mapped to the extension's stable dotted commands, plus bounded payloads.
use serde_json::{json, Value};
use crate::sys;
use crate::protocol;
use crate::temp::{self, Tracked};
use crate::errors::{CliError, fail, usage};

pub const MAX_EXTENSION_REQUEST_BYTES: i64 = 524288;
pub const MAX_UPLOAD_FILES: usize = 16;
const MAX_UPLOAD_BYTES: i64 = 8388608;
const MAX_UPLOAD_CHUNKS: i64 = 32;
const UPLOAD_CHUNK_BYTES: i64 = 262144;
const MAX_BATCH_ACTIONS: usize = 20;
const MAX_PARALLEL: i64 = 8;

pub const GLOBAL_FLAGS: &str = "--keep --json --raw-json --version";
pub const GLOBAL_VALUES: &str = "--session --timeout --request-id --tab-id --max-nodes --wait-until";

pub fn words(list: &str) -> Vec<String> { list.split(" ").map(|s| s.to_string()).collect() }
pub fn one_of(list: &str, value: &str) -> bool { words(list).contains(&value.to_string()) }

// Arguments consumed by a global option, -1 when it is not one.
pub fn global_arity(arg: &str) -> i64 {
    if one_of(GLOBAL_FLAGS, arg) { 0 } else if one_of(GLOBAL_VALUES, arg) { 1 } else { -1 }
}

pub fn without_global(raw: &Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut i: usize = 0;
    while i < raw.len() {
        let n = global_arity(&raw[i]);
        if n >= 0 { i += 1 + n as usize; } else { out.push(raw[i].clone()); i += 1; }
    }
    out
}

fn command_flags(path: &str) -> String {
    let f = match path {
        "sessions start" => "--mobile --width --height --user-window",
        "tabs create" => "--user-window --focus --no-focus",
        "open" => "--user-window --focus --no-focus",
        "navigate" => "--user-window --focus --no-focus",
        "console read" => "--clear",
        "observe" => "--changes",
        "upload" => "--via",
        "update" => "--check --skip --auto --auto-check --rollback",
        "wait" => "--ready --absent --url --text --selector --state --stable --timeout-ms",
        _ => "",
    };
    f.to_string()
}

pub fn command_options(command: &str, args: &Vec<String>) -> String {
    let path = if args.is_empty() { command.to_string() } else { format!("{} {}", command, args[0]) };
    let found = command_flags(&path);
    if found.is_empty() { command_flags(command) } else { found }
}

fn numeric(arg: &str) -> bool {
    if !arg.starts_with("-") || arg.len() < 2 { return false; }
    let mut dots = 0;
    let mut digits = 0;
    let rest = arg[1..].to_string();
    for c in rest.chars() { if c == '.' { dots += 1; } else if c.is_ascii_digit() { digits += 1; } else { return false; } }
    digits > 0 && dots <= 1 && !rest.starts_with(".") && !rest.ends_with(".")
}

pub fn reject_unknown(args: &Vec<String>, allowed: &str) -> Result<(), CliError> {
    for arg in args {
        // Negative numeric operands are not flags.
        if arg.starts_with("-") && arg != "-" && !numeric(arg) && !one_of(allowed, arg) {
            return Err(fail("unknown_option", &format!("unknown option: {}", arg)));
        }
    }
    Ok(())
}

pub struct Split { pub raw: Vec<String>, pub slot: i64, pub operand: String }

fn opaque_slot(command: &str) -> i64 {
    match command { "fill" => 1, "type" => 1, "select" => 1, "eval" => 0, "evaluate" => 0, _ => -1 }
}

// Protects one data operand from option extraction, never the whole tail. `--` is allowed only
// immediately at such a slot, with one final value.
pub fn split_opaque(raw: &Vec<String>) -> Result<Split, CliError> {
    let plain = Split { raw: raw.clone(), slot: -1, operand: String::new() };
    let mut indices: Vec<usize> = Vec::new();
    let mut index: usize = 0;
    while index < raw.len() {
        let n = global_arity(&raw[index]);
        if n >= 0 { index += 1 + n as usize; } else { indices.push(index); index += 1; }
        if indices.is_empty() { continue; }
        let slot = opaque_slot(&raw[indices[0]]);
        if slot < 0 || indices.len() as i64 != slot + 1 { continue; }
        let at = index;
        if at >= raw.len() { return Ok(plain); }
        let mut probe = at;
        while probe < raw.len() && global_arity(&raw[probe]) >= 0 { probe += 1 + global_arity(&raw[probe]) as usize; }
        if probe < raw.len() && raw[probe] == "--" {
            if probe + 2 != raw.len() { return Err(usage("-- requires exactly one final opaque data operand")); }
            let mut head: Vec<String> = Vec::new();
            for i in 0..probe { head.push(raw[i].clone()); }
            return Ok(Split { raw: head, slot: slot, operand: raw[probe + 1].clone() });
        }
        if slot == 1 {
            let mut rest: Vec<String> = Vec::new();
            for i in 0..raw.len() { if i != at { rest.push(raw[i].clone()); } }
            return Ok(Split { raw: rest, slot: slot, operand: raw[at].clone() });
        }
        return Ok(plain);
    }
    Ok(plain)
}

pub fn checked_request_id(id: &str) -> Result<String, CliError> {
    if !protocol::valid_id(id) { return Err(usage("request IDs must be 1-128 ASCII letters, digits, `_`, `.`, `:`, or `-`")); }
    Ok(id.to_string())
}

fn parse_int(value: &str) -> Option<i64> {
    let mut t = value.trim().to_string();
    if t.starts_with("+") { t = t[1..].to_string(); }
    match t.parse::<i64>() { Ok(n) => Some(n), Err(_) => None }
}

pub fn integer(value: &str, minimum: i64, maximum: i64) -> Result<i64, CliError> {
    let n = match parse_int(value) { Some(n) => n, None => return Err(usage(&format!("expected integer, got '{}'", value))) };
    if n < minimum || n > maximum { return Err(usage(&format!("integer must be between {} and {}", minimum, maximum))); }
    Ok(n)
}
pub fn positive(value: &str) -> Result<i64, CliError> { integer(value, 1, 2147483647) }

fn dimension(value: &str) -> Result<i64, CliError> {
    let n = match parse_int(value) { Some(n) => n, None => return Err(usage(&format!("expected integer, got '{}'", value))) };
    if n < 1 || n > 16384 { return Err(usage("dimension must be between 1 and 16384")); }
    Ok(n)
}

pub fn exact(args: &Vec<String>, count: usize, text: &str) -> Result<(), CliError> {
    if args.len() != count { return Err(usage(&format!("usage: overseer-browser {}", text))); }
    Ok(())
}
pub fn require(args: &Vec<String>, count: usize, text: &str) -> Result<(), CliError> {
    if args.len() < count { return Err(usage(&format!("usage: overseer-browser {}", text))); }
    Ok(())
}

fn url_params(args: &Vec<String>, text: &str, require_url: bool) -> Result<Value, CliError> {
    let mut params = json!({});
    let mut urls: Vec<String> = Vec::new();
    let mut focus: i64 = -1;
    for item in args {
        if item == "--user-window" {
            protocol::put(&mut params, "window", json!("user"));
        } else if item == "--focus" {
            if focus == 0 { return Err(usage("--focus and --no-focus cannot be combined")); }
            focus = 1;
        } else if item == "--no-focus" {
            if focus == 1 { return Err(usage("--focus and --no-focus cannot be combined")); }
            focus = 0;
        } else {
            urls.push(item.clone());
        }
    }
    if (require_url && urls.len() != 1) || (!require_url && urls.len() > 1) { return Err(usage(&format!("usage: overseer-browser {}", text))); }
    if urls.len() == 1 { protocol::put(&mut params, "url", json!(urls[0])); }
    if focus >= 0 { protocol::put(&mut params, "focus", json!(focus == 1)); }
    Ok(params)
}

fn session_start(args: &Vec<String>) -> Result<Value, CliError> {
    let text = "usage: overseer-browser sessions start [NAME] [--mobile [--width PX] [--height PX]] [--user-window]";
    let mut params = json!({});
    let mut names: Vec<String> = Vec::new();
    let mut mobile = false;
    let mut user_window = false;
    let mut sized = false;
    let mut i: usize = 0;
    while i < args.len() {
        let item = args[i].clone();
        if item == "--mobile" {
            mobile = true;
        } else if item == "--user-window" {
            user_window = true;
        } else if item == "--width" || item == "--height" {
            i += 1;
            if i >= args.len() { return Err(usage(text)); }
            protocol::put(&mut params, &item[2..].to_string(), json!(integer(&args[i], 1, 10000)?));
            sized = true;
        } else {
            names.push(item);
        }
        i += 1;
    }
    if names.len() > 1 { return Err(usage(text)); }
    if user_window && mobile { return Err(usage("--user-window cannot be combined with --mobile")); }
    if sized && !mobile { return Err(usage("--width and --height apply only with --mobile")); }
    if names.len() == 1 { protocol::put(&mut params, "name", json!(names[0])); }
    if mobile { protocol::put(&mut params, "mobile", json!(true)); }
    if user_window { protocol::put(&mut params, "user_window", json!(true)); }
    Ok(params)
}

pub struct Request { pub command: String, pub params: Value }
fn req(command: &str, params: Value) -> Result<Request, CliError> { Ok(Request { command: command.to_string(), params: params }) }
fn unknown(command: &str) -> CliError { fail("unknown_command", &format!("unknown command: {}", command)) }

fn tail(args: &Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for i in 1..args.len() { out.push(args[i].clone()); }
    out
}

fn batch_group(command: &str) -> bool {
    one_of("windows.resize tabs.list tabs.create tabs.select tabs.focus tabs.close tabs.return navigate back forward reload snapshot observe click hover fill type select press scroll evaluate console.start console.read console.stop network.read screenshot.visible screenshot.element", command)
}

pub fn batch_request_bytes(payload: &Value) -> i64 {
    let id = "r".repeat(128);
    let session = "s".repeat(128);
    json!({"version": 1, "kind": "request", "request_id": id, "command": "batch", "session_key": session, "params": payload}).to_string().len() as i64
}

fn parse_batch(source: &str) -> Result<Value, CliError> {
    let contract = "batch requires a finite JSON array or object contract";
    if source.len() as i64 > MAX_EXTENSION_REQUEST_BYTES - (batch_request_bytes(&json!({})) - 2) { return Err(usage(contract)); }
    let parsed = match serde_json::from_str::<Value>(source) { Ok(v) => v, Err(_) => return Err(usage(contract)) };
    let payload = if parsed.is_array() {
        json!({"actions": parsed})
    } else if parsed.is_object() {
        if !protocol::keys_within(&parsed, "actions stop_on_error max_parallel") {
            return Err(usage("batch object may contain only actions, stop_on_error, and max_parallel"));
        }
        parsed
    } else {
        return Err(usage("batch requires a JSON array or object contract"));
    };
    let count = match payload["actions"].as_array() { Some(a) => a.len(), None => 0 };
    if count < 1 || count > MAX_BATCH_ACTIONS { return Err(usage("batch actions must contain 1-20 objects")); }
    if let Some(actions) = payload["actions"].as_array() {
        let mut index = 0;
        for action in actions {
            if !action.is_object() || !protocol::keys_within(action, "command params") {
                return Err(usage(&format!("batch action {} must contain only command and params", index)));
            }
            if !protocol::is_text(action, "command") || !batch_group(&protocol::text(action, "command")) {
                return Err(usage(&format!("batch action {} uses an unsupported command", index)));
            }
            if let Some(p) = action.get("params") { if !p.is_object() { return Err(usage(&format!("batch action {} params must be an object", index))); } }
            index += 1;
        }
    }
    if protocol::has(&payload, "stop_on_error") && protocol::flag(&payload, "stop_on_error").is_none() { return Err(usage("batch stop_on_error must be boolean")); }
    if protocol::has(&payload, "max_parallel") {
        let n = match protocol::int(&payload, "max_parallel") { Some(n) => n, None => 0 };
        if n < 1 || n > MAX_PARALLEL { return Err(usage("batch max_parallel must be an integer between 1 and 8")); }
    }
    if batch_request_bytes(&payload) > MAX_EXTENSION_REQUEST_BYTES { return Err(usage(contract)); }
    Ok(payload)
}

fn wait_params(args: &Vec<String>) -> Result<Value, CliError> {
    let text = "usage: overseer-browser wait (--ready | --url TEXT | --text TEXT [--absent] | --selector CSS [--state visible|hidden|enabled] | --stable MS) [--timeout-ms N]";
    let mut params = json!({});
    let mut conditions = 0;
    let mut i: usize = 0;
    while i < args.len() {
        let flag = args[i].clone();
        i += 1;
        if flag == "--ready" {
            protocol::put(&mut params, "ready", json!(true));
            conditions += 1;
        } else if flag == "--absent" {
            protocol::put(&mut params, "absent", json!(true));
        } else if one_of("--url --text --selector --state --stable --timeout-ms", &flag) {
            if i >= args.len() { return Err(usage(&format!("{} requires a value", flag))); }
            let value = args[i].clone();
            i += 1;
            if flag == "--url" {
                protocol::put(&mut params, "url_contains", json!(value));
                conditions += 1;
            } else if flag == "--text" {
                protocol::put(&mut params, "text", json!(value));
                conditions += 1;
            } else if flag == "--selector" {
                protocol::put(&mut params, "selector", json!(value));
                conditions += 1;
            } else if flag == "--state" {
                if value != "visible" && value != "hidden" && value != "enabled" { return Err(usage("--state must be visible, hidden, or enabled")); }
                protocol::put(&mut params, "state", json!(value));
            } else if flag == "--stable" {
                protocol::put(&mut params, "dom_stable_ms", json!(integer(&value, 100, 30000)?));
                conditions += 1;
            } else {
                protocol::put(&mut params, "timeout_ms", json!(integer(&value, 1, 45000)?));
            }
        } else {
            return Err(usage(text));
        }
    }
    if conditions != 1 { return Err(usage("wait requires exactly one condition: --ready, --url, --text, --selector, or --stable")); }
    Ok(params)
}

fn grouped(command: &str, args: &Vec<String>) -> Result<Request, CliError> {
    require(args, 1, &format!("{} ACTION", command))?;
    let action = args[0].clone();
    let rest = tail(args);
    let mut params = json!({});
    if command == "windows" {
        if action != "resize" { return Err(unknown(&format!("{}.{}", command, action))); }
        if rest.len() < 2 || rest.len() > 4 { return Err(usage("usage: overseer-browser windows resize WIDTH HEIGHT [LEFT TOP]")); }
        protocol::put(&mut params, "width", json!(dimension(&rest[0])?));
        protocol::put(&mut params, "height", json!(dimension(&rest[1])?));
        if rest.len() > 2 { protocol::put(&mut params, "left", json!(integer(&rest[2], -16384, 16384)?)); }
        if rest.len() > 3 { protocol::put(&mut params, "top", json!(integer(&rest[3], -16384, 16384)?)); }
    } else if command == "tabs" {
        if action == "create" {
            params = url_params(&rest, "tabs create [URL] [--user-window] [--focus]", false)?;
        } else if action == "focus" {
            if rest.len() > 1 { return Err(usage("usage: overseer-browser tabs focus [TAB_ID]")); }
            if rest.len() == 1 { protocol::put(&mut params, "tab_id", json!(positive(&rest[0])?)); }
        } else if action == "list" {
            exact(&rest, 0, "tabs list")?;
        } else if one_of("select close borrow return", &action) {
            exact(&rest, 1, &format!("tabs {} TAB_ID", action))?;
            protocol::put(&mut params, "tab_id", json!(positive(&rest[0])?));
        } else {
            return Err(unknown(&format!("{}.{}", command, action)));
        }
    } else if command == "sessions" {
        if action == "start" {
            params = session_start(&rest)?;
        } else if action == "stop" || action == "list" {
            exact(&rest, 0, &format!("sessions {}", action))?;
        } else {
            return Err(unknown(&format!("{}.{}", command, action)));
        }
    } else {
        if action != "start" && action != "stop" { return Err(unknown(&format!("{}.{}", command, action))); }
        exact(&rest, 0, &format!("{} {}", command, action))?;
    }
    req(&format!("{}.{}", command, action), params)
}

pub fn map_command(command: &str, given: &Vec<String>, slot: i64, operand: &str) -> Result<Request, CliError> {
    let mut args = given.clone();
    let mut checked: Vec<String> = vec![command.to_string()];
    for a in given { checked.push(a.clone()); }
    let mut split_slot = slot;
    let mut split_value = operand.to_string();
    if slot < 0 {
        let s = split_opaque(&checked)?;
        checked = s.raw;
        split_slot = s.slot;
        split_value = s.operand;
    }
    reject_unknown(&tail(&checked), &command_options(command, given))?;
    if split_slot >= 0 {
        args = tail(&checked);
        args.insert(split_slot as usize, split_value);
    }
    let n = args.len();
    match command {
        "console" => {
            require(&args, 1, "console start|read [--clear]|stop")?;
            let action = args[0].clone();
            let rest = tail(&args);
            if action == "start" || action == "stop" {
                exact(&rest, 0, &format!("console {}", action))?;
                return req(&format!("console.{}", action), json!({}));
            }
            if action == "read" {
                if rest.is_empty() { return req("console.read", json!({})); }
                exact(&rest, 1, "console read [--clear]")?;
                if rest[0] != "--clear" { return Err(usage("usage: overseer-browser console read [--clear]")); }
                return req("console.read", json!({"clear": true}));
            }
            Err(unknown(&format!("console.{}", action)))
        }
        "network" => {
            require(&args, 1, "network start|stop|read [LIMIT]")?;
            let action = args[0].clone();
            if action == "start" || action == "stop" {
                exact(&args, 1, &format!("network {}", action))?;
                return req(&format!("network.{}", action), json!({}));
            }
            if action != "read" { return Err(unknown(&format!("network.{}", action))); }
            if n > 2 { return Err(usage("usage: overseer-browser network read [LIMIT]")); }
            if n == 1 { return req("network.read", json!({})); }
            req("network.read", json!({"limit": integer(&args[1], 1, 200)?}))
        }
        "batch" => { exact(&args, 1, "batch JSON")?; req("batch", parse_batch(&args[0])?) }
        "open" => req("navigate", url_params(&args, "open URL [--user-window] [--focus]", true)?),
        "snapshot" | "observe" => {
            if command == "observe" && n == 1 && args[0] == "--changes" { return req(command, json!({"changes": true})); }
            exact(&args, 0, command)?;
            req(command, json!({}))
        }
        "eval" | "evaluate" => { exact(&args, 1, &format!("{} SOURCE", command))?; req("evaluate", json!({"source": args[0]})) }
        "screenshot" => { exact(&args, 0, "screenshot")?; req("screenshot.visible", json!({})) }
        "close" => { exact(&args, 0, "close")?; req("sessions.stop", json!({})) }
        "navigate" => req(command, url_params(&args, "navigate URL [--user-window] [--focus]", true)?),
        "back" | "forward" | "reload" => { exact(&args, 0, command)?; req(command, json!({})) }
        "sessions" | "windows" | "tabs" | "capture" => grouped(command, &args),
        "click" | "hover" => { exact(&args, 1, &format!("{} REF", command))?; req(command, json!({"ref": args[0]})) }
        "fill" | "select" => { exact(&args, 2, &format!("{} REF VALUE", command))?; req(command, json!({"ref": args[0], "value": args[1]})) }
        "type" => { exact(&args, 2, "type REF TEXT")?; req(command, json!({"ref": args[0], "text": args[1]})) }
        "press" => {
            if n < 1 || n > 2 { return Err(usage("usage: overseer-browser press KEY [REF]")); }
            if n == 1 { req(command, json!({"key": args[0]})) } else { req(command, json!({"key": args[0], "ref": args[1]})) }
        }
        "scroll" => {
            if n < 1 || n > 3 { return Err(usage("usage: overseer-browser scroll Y | scroll REF | scroll X Y | scroll REF X Y")); }
            if n == 1 {
                if args[0].starts_with("osr-") { return req(command, json!({"ref": args[0]})); }
                return req(command, json!({"y": integer(&args[0], -100000, 100000)?}));
            }
            if n == 2 { return req(command, json!({"x": integer(&args[0], -100000, 100000)?, "y": integer(&args[1], -100000, 100000)?})); }
            req(command, json!({"ref": args[0], "x": integer(&args[1], -100000, 100000)?, "y": integer(&args[2], -100000, 100000)?}))
        }
        "wait" => req("wait.for", wait_params(&args)?),
        "cancel" => { exact(&args, 1, "cancel REQUEST_ID")?; req(command, json!({"request_id": checked_request_id(&args[0])?})) }
        "extension" => {
            if n != 1 || args[0] != "reload" { return Err(usage("usage: overseer-browser extension reload")); }
            req("extension.reload", json!({}))
        }
        "takeover" => {
            if n > 1 || (n == 1 && args[0] != "prompt" && args[0] != "resume") { return Err(usage("usage: overseer-browser takeover [prompt|resume]")); }
            if n == 1 && args[0] == "resume" { return req("takeover.resume", json!({})); }
            req("takeover.prompt", json!({}))
        }
        "screenshot-element" | "element-screenshot" => { exact(&args, 1, &format!("{} REF", command))?; req("screenshot.element", json!({"ref": args[0]})) }
        _ => Err(unknown(command)),
    }
}

pub fn apply_targeting(command: &str, params: &mut Value, tab_id: i64, max_nodes: i64, wait_until: &str) -> Result<(), CliError> {
    if tab_id > 0 {
        if !one_of("dom.query tabs.focus navigate back forward reload snapshot observe wait.for click hover fill type select press scroll evaluate screenshot.visible screenshot.element upload console.start console.read console.stop network.start network.stop network.read", command) {
            return Err(usage(&format!("--tab-id does not apply to {}", command)));
        }
        if !protocol::has(params, "tab_id") { protocol::put(params, "tab_id", json!(tab_id)); }
    }
    if max_nodes > 0 {
        if command != "snapshot" && command != "observe" { return Err(usage("--max-nodes applies only to snapshot and observe")); }
        protocol::put(params, "max_nodes", json!(max_nodes));
    }
    if !wait_until.is_empty() {
        if !one_of("navigate tabs.create back forward reload", command) { return Err(usage(&format!("--wait-until does not apply to {}", command))); }
        protocol::put(params, "wait_until", json!(wait_until));
    }
    Ok(())
}

pub fn output_format(path: &str) -> Result<String, CliError> {
    let name = sys::base(path);
    let suffix = match name.rfind(".") { Some(i) => if i > 0 { name[i..].to_lowercase() } else { String::new() }, None => String::new() };
    if suffix == ".png" { return Ok("png".to_string()); }
    if suffix == ".jpg" || suffix == ".jpeg" { return Ok("jpeg".to_string()); }
    let shown = if suffix.is_empty() { "<none>".to_string() } else { suffix };
    Err(fail("screenshot_format", &format!("unsupported screenshot output suffix {}; use .png, .jpg, .jpeg", shown)))
}

fn magic(data: &Vec<u8>, format: &str) -> bool {
    let want: Vec<u8> = if format == "png" { vec![137, 80, 78, 71, 13, 10, 26, 10] } else { vec![255, 216, 255] };
    if data.len() < want.len() { return false; }
    for i in 0..want.len() { if data[i] != want[i] { return false; } }
    true
}

// Writes the image of a screenshot response and replaces the data with its path.
pub fn materialize(payload: &Value, output: &str, tracked: &mut Option<Tracked>) -> Result<Value, CliError> {
    if protocol::flag(payload, "ok") != Some(true) || !payload["result"].is_object() { return Ok(payload.clone()); }
    let result = payload["result"].clone();
    if !protocol::is_text(&result, "data") { return Err(fail("protocol_error", "screenshot response did not contain image data")); }
    let data = match std::encoding::base64::decode(&protocol::text(&result, "data")) {
        Ok(d) => d,
        Err(_) => return Err(fail("protocol_error", "screenshot response contained invalid image data")),
    };
    if data.len() > 870400 { return Err(fail("screenshot_too_large", "screenshot exceeds the native frame image limit")); }
    let mut metadata = result.clone();
    if let Some(map) = metadata.as_object_mut() { map.remove("data"); }
    protocol::put(&mut metadata, "data_available", json!(true));
    let path = sys::expand(output);
    let expected = output_format(&path)?;
    if !protocol::is_text(&result, "format") { return Err(fail("screenshot_format", "screenshot response did not report an image format")); }
    let mut reported = protocol::text(&result, "format");
    if reported.to_lowercase() == "jpg" || reported.to_lowercase() == "jpeg" { reported = "jpeg".to_string(); } else { reported = reported.to_lowercase(); }
    if reported != expected { return Err(fail("screenshot_format", &format!("screenshot response format '{}' cannot be written to a .{} path", reported, expected))); }
    if let Some(bytes) = result.get("bytes") {
        if !bytes.is_null() && bytes.as_i64() != Some(data.len() as i64) { return Err(fail("screenshot_format", "screenshot response byte count does not match its encoded data")); }
    }
    if !magic(&data, &expected) { return Err(fail("screenshot_format", &format!("screenshot response bytes are not valid {} data", expected))); }
    let written = match tracked {
        Some(t) => temp::write_bytes(t, &path, &data),
        None => {
            let full = sys::absolute(&path);
            match std::fs::create_dir_all(sys::parent(&full)) { Ok(_) => sys::atomic_write(&full, &data, 384), Err(e) => Err(format!("{}", e)) }
        }
    };
    if let Err(e) = written { return Err(fail("native_io_error", &e)); }
    protocol::put(&mut metadata, "path", json!(path));
    let mut out = payload.clone();
    protocol::put(&mut out, "result", metadata);
    Ok(out)
}

fn mime(name: &str) -> String {
    let lower = name.to_lowercase();
    let suffix = match lower.rfind(".") { Some(i) => lower[i + 1..].to_string(), None => String::new() };
    let m = match suffix.as_str() {
        "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif", "webp" => "image/webp", "svg" => "image/svg+xml",
        "pdf" => "application/pdf", "txt" => "text/plain", "csv" => "text/csv", "html" | "htm" => "text/html", "css" => "text/css",
        "js" => "text/javascript", "json" => "application/json", "xml" => "application/xml", "zip" => "application/zip",
        "gz" => "application/gzip", "mp4" => "video/mp4", "webm" => "video/webm", "mp3" => "audio/mpeg", "wav" => "audio/x-wav",
        "doc" => "application/msword", "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel", "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint", "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "md" => "text/markdown", "ico" => "image/vnd.microsoft.icon", "mov" => "video/quicktime",
        _ => "application/octet-stream",
    };
    m.to_string()
}

fn hidden_character(c: char) -> bool {
    let n = c as u32;
    n < 32 || (n >= 127 && n < 160) || n == 173 || (n >= 8203 && n <= 8207) || (n >= 8234 && n <= 8238) || (n >= 8288 && n <= 8303) || n == 65279 || (n >= 57344 && n <= 63743)
}

pub fn upload_filename(path: &str) -> Result<String, CliError> {
    let name = sys::base(path);
    if name.is_empty() || name == "." || name == ".." { return Err(fail("invalid_upload", "upload filename must be a non-empty basename")); }
    if name.contains("\\") { return Err(fail("invalid_upload", "upload filename must not contain path separators")); }
    for c in name.chars() {
        if c as u32 == 65533 { return Err(fail("invalid_upload", "upload filename must be valid UTF-8")); }
        if hidden_character(c) { return Err(fail("invalid_upload", "upload filename must not contain control characters")); }
    }
    if name.len() > 255 { return Err(fail("invalid_upload", "upload filename exceeds the 255-byte limit")); }
    Ok(name)
}

pub struct Upload { pub path: String, pub filename: String, pub mime: String, pub chunks: i64 }

pub fn plan_upload(paths: &Vec<String>, reference: &str) -> Result<Vec<Upload>, CliError> {
    if paths.is_empty() || paths.len() > MAX_UPLOAD_FILES { return Err(fail("invalid_upload", "upload accepts 1-16 files")); }
    if reference.is_empty() || reference.len() > 128 { return Err(usage("upload requires an element REF and PATH")); }
    let mut out: Vec<Upload> = Vec::new();
    let mut bytes: i64 = 0;
    let mut chunks: i64 = 0;
    for path in paths {
        let filename = upload_filename(path)?;
        let size = match sys::stat(path) { Some(i) => if i.is_file() { i.size } else { -1 }, None => -1 };
        if size < 0 || sys::read_at(path, 0, 1).is_err() { return Err(fail("invalid_upload", &format!("upload file is not readable: {}", sys::base(path)))); }
        let total = if size == 0 { 1 } else { (size + UPLOAD_CHUNK_BYTES - 1) / UPLOAD_CHUNK_BYTES };
        bytes += size;
        chunks += total;
        if size > MAX_UPLOAD_BYTES { return Err(fail("upload_too_large", "upload exceeds the 8 MiB limit")); }
        let kind = mime(&filename);
        out.push(Upload { path: path.clone(), filename: filename, mime: kind, chunks: total });
    }
    if bytes > MAX_UPLOAD_BYTES { return Err(fail("upload_too_large", "upload file set exceeds the 8 MiB limit")); }
    if chunks > MAX_UPLOAD_CHUNKS { return Err(fail("upload_too_large", "upload file set exceeds the 32-chunk limit")); }
    Ok(out)
}

pub fn upload_chunk(upload: &Upload, id: &str, index: i64, reference: &str, file_index: i64, file_total: i64) -> Result<Value, CliError> {
    let data = match sys::read_at(&upload.path, index * UPLOAD_CHUNK_BYTES, UPLOAD_CHUNK_BYTES) { Ok(d) => d, Err(e) => return Err(fail("native_io_error", &e)) };
    let mut payload = json!({"upload_id": id, "index": index, "total": upload.chunks, "chunk": std::encoding::base64::encode(&data),
        "ref": reference, "filename": upload.filename, "mime_type": upload.mime});
    if file_total > 1 {
        protocol::put(&mut payload, "file_index", json!(file_index));
        protocol::put(&mut payload, "file_total", json!(file_total));
    }
    Ok(payload)
}

fn argv(line: &str) -> Vec<String> { words(line) }

#[test]
fn opaque_operands_are_data() {
    let s = split_opaque(&argv("fill osr-1 --json --timeout 1")).unwrap();
    assert!(s.slot == 1 && s.operand == "--json");
    let r = map_command("fill", &argv("osr-1"), 1, "--json").unwrap();
    assert_eq!(r.params["value"].as_str(), Some("--json"));
    assert!(split_opaque(&argv("eval -- a b")).is_err());
    assert_eq!(split_opaque(&argv("eval -- -1")).unwrap().operand, "-1");
}

#[test]
fn commands_map_to_the_wire() {
    assert_eq!(map_command("open", &argv("https://example.com --no-focus"), -1, "").unwrap().params["focus"].as_bool(), Some(false));
    assert_eq!(map_command("scroll", &argv("-5"), -1, "").unwrap().params["y"].as_i64(), Some(-5));
    assert!(map_command("tabs", &argv("select x"), -1, "").is_err());
    assert!(map_command("wait", &argv("--ready --url x"), -1, "").is_err());
    assert!(map_command("sessions", &argv("start a --width 3"), -1, "").is_err());
    assert_eq!(map_command("close", &Vec::new(), -1, "").unwrap().command, "sessions.stop");
}

#[test]
fn batch_is_bounded() {
    assert!(parse_batch("[{\"command\":\"click\",\"params\":{}}]").is_ok());
    assert!(parse_batch("[]").is_err());
    assert!(parse_batch("[{\"command\":\"upload\"}]").is_err());
    assert!(parse_batch("{\"actions\":[{\"command\":\"click\"}],\"max_parallel\":9}").is_err());
}

#[test]
fn uploads_are_bounded() {
    assert!(upload_filename("/x/a\u{202e}b").is_err());
    assert_eq!(upload_filename("/x/a.pdf").unwrap(), "a.pdf");
    assert_eq!(mime("a.PNG"), "image/png");
}
