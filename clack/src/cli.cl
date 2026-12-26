// The overseer-browser command line.
use serde_json::{json, Value};
use crate::sys;
use crate::protocol;
use crate::runtime::{self, Paths};
use crate::isolation;
use crate::temp;
use crate::evidence;
use crate::updates;
use crate::commands as cmd;
use crate::errors::{CliError, fail, usage, envelope};

pub const CLI_VERSION: &str = env!("CARGO_PKG_VERSION");
const RETRY_DELAYS_MS: &str = "0 50 100 250 500 1000 2000 4000 4000";
const COMMANDS: &str = "health status doctor qa timelapse record dom version install update uninstall refresh-extension help sessions windows tabs open close navigate back forward reload snapshot observe click hover fill type select press scroll evaluate eval console network batch capture screenshot screenshot-element element-screenshot upload takeover cancel wait extension";
const UPDATE_USAGE: &str = "update [--check | --skip | --auto on|off|status | --auto-check on|off | --rollback]";

fn usage_table() -> Vec<(String, String)> {
    let mut t: Vec<(String, String)> = Vec::new();
    let lines = "health=health
status=status
doctor=doctor
qa=qa pack DIR
qa pack=qa pack DIR
timelapse=timelapse DIR FRAMES INTERVAL_SECONDS
record=record start|restart [FPS SECONDS MAX_BYTES] | status | stop [FILE.webm|FILE.mp4] | clear
record start=record start [FPS SECONDS MAX_BYTES]
record restart=record restart [FPS SECONDS MAX_BYTES]
record status=record status
record stop=record stop [FILE.webm|FILE.mp4]
record clear=record clear
dom=dom find LOCATOR | get QUERY LOCATOR [NAMES...] | is STATE LOCATOR
dom find=dom find LOCATOR
dom get=dom get text|html|value|attribute|count|box|computedstyles LOCATOR [NAMES...]
dom is=dom is visible|enabled|checked|editable|attached LOCATOR
version=version | --version
install=install
update=update [--check | --skip | --auto on|off|status | --auto-check on|off | --rollback]
uninstall=uninstall
refresh-extension=refresh-extension
help=help [COMMAND [ACTION]]
sessions=sessions start [NAME] [--mobile [--width PX] [--height PX]] [--user-window] | stop | list
sessions start=sessions start [NAME] [--mobile [--width PX] [--height PX]] [--user-window]
sessions stop=sessions stop
sessions list=sessions list
windows=windows resize WIDTH HEIGHT [LEFT TOP]
windows resize=windows resize WIDTH HEIGHT [LEFT TOP]
tabs=tabs list | create [URL] [--user-window] [--focus] | focus [TAB_ID] | select|close|borrow|return TAB_ID
tabs list=tabs list
tabs create=tabs create [URL] [--user-window] [--focus]
tabs focus=tabs focus [TAB_ID]
tabs select=tabs select TAB_ID
tabs close=tabs close TAB_ID
tabs borrow=tabs borrow TAB_ID
tabs return=tabs return TAB_ID
open=open URL [--user-window] [--focus]
close=close
navigate=navigate URL [--user-window] [--focus]
back=back
forward=forward
reload=reload
snapshot=snapshot
observe=observe [--changes]
click=click REF
hover=hover REF
fill=fill REF VALUE
type=type REF TEXT
select=select REF VALUE
press=press KEY [REF]
scroll=scroll Y | scroll REF | scroll X Y | scroll REF X Y
evaluate=evaluate SOURCE
eval=eval SOURCE
console=console start|read [--clear]|stop
console start=console start
console read=console read [--clear]
console stop=console stop
network=network start|stop|read [LIMIT]
network start=network start
network stop=network stop
network read=network read [LIMIT]
batch=batch JSON
capture=capture start|stop
capture start=capture start
capture stop=capture stop
screenshot=screenshot [PATH]
screenshot-element=screenshot-element REF [PATH]
element-screenshot=element-screenshot REF [PATH]
upload=upload [--via] REF PATH [PATH...]
takeover=takeover [prompt|resume]
takeover prompt=takeover prompt
takeover resume=takeover resume
cancel=cancel REQUEST_ID
extension=extension reload
wait=wait (--ready | --url TEXT | --text TEXT [--absent] | --selector CSS [--state visible|hidden|enabled] | --stable MS) [--timeout-ms N]
dom get text=dom get text LOCATOR
dom get html=dom get html LOCATOR
dom get value=dom get value LOCATOR
dom get attribute=dom get attribute LOCATOR NAME
dom get count=dom get count LOCATOR
dom get box=dom get box LOCATOR
dom get computedstyles=dom get computedstyles LOCATOR NAMES...
dom is visible=dom is visible LOCATOR
dom is enabled=dom is enabled LOCATOR
dom is checked=dom is checked LOCATOR
dom is editable=dom is editable LOCATOR
dom is attached=dom is attached LOCATOR";
    for line in lines.lines() {
        if let Some(i) = line.find("=") { t.push((line[..i].to_string(), line[i + 1..].to_string())); }
    }
    t
}

fn help_flag(a: &str) -> bool { a == "-h" || a == "--help" }

// Help wins over missing operands, malformed options and session identity.
pub fn help_payload(raw: &Vec<String>) -> Option<Value> {
    let table = usage_table();
    let mut words = cmd::without_global(raw);
    let mut has_sub = false;
    if words.len() > 1 && words[1] == "help" {
        let prefix = format!("{} ", words[0]);
        for e in &table { if e.0.starts_with(&prefix) { has_sub = true; } }
    }
    let help_command = !words.is_empty() && (words[0] == "help" || has_sub);
    let mut flagged = false;
    for a in raw { if help_flag(a) { flagged = true; } }
    if !raw.is_empty() && !flagged && !help_command { return None; }
    let mut kept: Vec<String> = Vec::new();
    let mut removed = false;
    for w in &words {
        if help_flag(w) { continue; }
        if help_command && !removed && w == "help" { removed = true; continue; }
        kept.push(w.clone());
    }
    let mut path = if help_command && kept.is_empty() { "help".to_string() } else { String::new() };
    let mut candidate = String::new();
    let most = if kept.len() < 3 { kept.len() } else { 3 };
    for i in 0..most {
        candidate = if i == 0 { kept[0].clone() } else { format!("{} {}", candidate, kept[i]) };
        for e in &table { if e.0 == candidate { path = candidate.clone(); } }
    }
    let mut line = "COMMAND [ARGS...] [OPTIONS]".to_string();
    let mut subcommands: Vec<String> = Vec::new();
    for e in &table {
        if e.0 == path { line = e.1.clone(); }
        if !path.is_empty() && e.0.starts_with(&format!("{} ", path)) { subcommands.push(e.0.clone()); }
    }
    let mut result = json!({"commands": cmd::words(COMMANDS), "usage": format!("overseer-browser {}", line),
        "options": "-h, --help; --session KEY; --timeout SECONDS; --request-id ID; --tab-id ID; --max-nodes N; --wait-until load|interactive; --keep; --json; --raw-json; -- VALUE (one final fill/type/select value or eval/evaluate source only; help still wins)"});
    if !path.is_empty() { protocol::put(&mut result, "subcommands", json!(subcommands)); }
    Some(json!({"ok": true, "result": result}))
}

pub fn checked_session_key(value: &str) -> Result<String, CliError> {
    if !protocol::valid_id(value) { return Err(usage("session keys must be 1-128 ASCII letters, digits, dots, colons, underscores or hyphens")); }
    Ok(value.to_string())
}

fn agent_key(identity: &str) -> String { format!("agent-{}", std::crypto::sha256::str(identity)[..32].to_string()) }

pub fn resolve_session_key(explicit: &str) -> Result<String, CliError> {
    if !explicit.is_empty() { return checked_session_key(explicit); }
    if sys::has_env("OVERSEER_BROWSER_SESSION") { return checked_session_key(&sys::env("OVERSEER_BROWSER_SESSION")); }
    for name in ["PI_SESSION_ID", "CODEX_THREAD_ID", "CLAUDE_SESSION_ID"] {
        let v = sys::env(name);
        if !v.is_empty() { return Ok(agent_key(&format!("{}:{}", name, v))); }
    }
    let session = sys::env("ULTRATERM_TMUX_SESSION");
    let slot = sys::env("ULTRATERM_SLOT");
    if !session.is_empty() && !slot.is_empty() {
        return Ok(agent_key(&format!("[{}, {}]", json!(session).to_string(), json!(slot).to_string())));
    }
    Ok(String::new())
}

pub fn checked_timeout(seconds: f64) -> Result<i64, CliError> {
    if !(seconds > 0.0 && seconds < 1.0e15) { return Err(usage("timeout must be a finite positive number")); }
    let bounded = if seconds < 0.2 { 0.2 } else if seconds > 300.0 { 300.0 } else { seconds };
    Ok((bounded * 1000.0) as i64)
}

fn validate_response(response: Value, request_id: &str) -> Result<Value, CliError> {
    let bad = |m: &str| fail("protocol_error", m);
    if !response.is_object() || protocol::int(&response, "version") != Some(1) || protocol::text(&response, "kind") != "response" {
        return Err(bad("native host returned an invalid response envelope"));
    }
    if protocol::text(&response, "request_id") != request_id { return Err(bad("native host returned a mismatched request")); }
    let ok = match protocol::flag(&response, "ok") { Some(b) => b, None => return Err(bad("native host returned an invalid response status")) };
    if ok {
        if protocol::has(&response, "error") { return Err(bad("native host returned an invalid successful response")); }
    } else {
        let e = response["error"].clone();
        if !e.is_object() || protocol::valid_error(&e).is_err() { return Err(bad("native host returned an invalid response error")); }
    }
    Ok(response)
}

fn remaining(deadline: i64) -> i64 { let left = deadline - sys::mono_ms(); if left < 1 { 1 } else { left } }

fn io_failure(f: unixsocket::Failure, closed: CliError) -> CliError {
    match f {
        unixsocket::Failure::Timeout => fail("timeout", "timed out waiting for the browser extension"),
        unixsocket::Failure::Closed => closed,
        unixsocket::Failure::Broken(_) => fail("native_io_error", "native host communication failed"),
    }
}

fn exchange(fd: i64, request: &Value, deadline: i64) -> Result<Value, CliError> {
    let invalid = || fail("protocol_error", "native host exchanged an invalid protocol frame");
    let disconnected = || fail("native_disconnected", "native host disconnected before returning a response");
    let frame = match protocol::encode_frame(request, false) { Ok(f) => f, Err(_) => return Err(invalid()) };
    if let Err(f) = unixsocket::write_all(fd, &frame, remaining(deadline)) { return Err(io_failure(f, disconnected())); }
    let header = match unixsocket::read_exact(fd, 4, remaining(deadline)) { Ok(h) => h, Err(f) => return Err(io_failure(f, disconnected())) };
    let size = match protocol::frame_length(&header, false) { Ok(n) => n, Err(_) => return Err(invalid()) };
    let payload = match unixsocket::read_exact(fd, size, remaining(deadline)) { Ok(p) => p, Err(f) => return Err(io_failure(f, invalid())) };
    match protocol::decode_payload(&payload) { Ok(v) => Ok(v), Err(_) => Err(invalid()) }
}

// Waits out the extension's reconnect backoff; an accepted request is never replayed.
fn connect(path: &str, deadline: i64) -> Result<i64, CliError> {
    for delay in cmd::words(RETRY_DELAYS_MS) {
        let delay = delay.parse::<i64>().unwrap_or(0);
        if delay > 0 {
            let left = deadline - sys::mono_ms();
            if left <= 0 { break; }
            sys::sleep_ms(if delay < left { delay } else { left });
        }
        match unixsocket::connect(path, remaining(deadline)) {
            Ok(fd) => return Ok(fd),
            Err(f) => match f {
                unixsocket::Failure::Timeout => return Err(fail("timeout", "timed out waiting for the browser extension")),
                unixsocket::Failure::Broken(text) => {
                    if !(text.contains("refused") || text.contains("No such file")) { return Err(fail("native_io_error", "native host communication failed")); }
                }
                unixsocket::Failure::Closed => {}
            },
        }
    }
    if sys::lstat(path).is_none() { return Err(fail("host_unavailable", "native host socket disappeared; reopen the extension")); }
    Err(fail("host_unavailable", "native host is not accepting connections"))
}

const SCOPE_REMEDIATION: &str = "no scoped action was performed. When the relay is idle, have its owner load or reload the updated OverSeer Browser extension at chrome://extensions, then retry. To start a separate managed session, use OVERSEER_BROWSER_CONNECTION=managed; that does not stop any relay session";

// Why a scoped command was refused; the refusal itself is never relaxed.
fn scope_refusal(capability: &Value, mode: &str) -> CliError {
    let result = capability["result"].clone();
    let mut probe_code = String::new();
    let reason = if protocol::flag(capability, "ok") != Some(true) {
        probe_code = protocol::text(&capability["error"], "code");
        if probe_code.is_empty() { probe_code = "invalid_response".to_string(); }
        "probe_error"
    } else if !result.is_object() {
        "probe_unusable"
    } else if protocol::flag(&result, "multi_session") != Some(true) {
        "capability_not_advertised"
    } else {
        "session_key_not_echoed"
    };
    let observed = protocol::text(&result, "extension_version");
    let shown = if protocol::is_text(&result, "extension_version") { json!(observed) } else { Value::Null };
    let connection = if mode.is_empty() { Value::Null } else { json!(mode) };
    let mut details = json!({"reason": reason, "observed_extension_version": shown, "required_version": CLI_VERSION, "connection_mode": connection});
    if !probe_code.is_empty() { protocol::put(&mut details, "probe_error_code", json!(probe_code)); }
    let mut message = format!("Scoped browser control requires the updated native host and OverSeer Browser 0.4.0+ extension (observed extension version: {}; required CLI version: {}; connection mode: {})",
        if observed.is_empty() { "unknown" } else { observed.as_str() }, CLI_VERSION, if mode.is_empty() { "unknown" } else { mode });
    if mode != "managed-isolated" { message = format!("{}; {}", message, SCOPE_REMEDIATION); }
    CliError { code: "extension_upgrade_required".to_string(), message: message, details: details }
}

pub fn send(command: &str, params: &Value, timeout_ms: i64, paths: &Paths, request_id: &str, session_key: &str, auth: &str, mode: &str) -> Result<Value, CliError> {
    let mut token = auth.to_string();
    if token.is_empty() {
        if !runtime::is_private_file(&paths.token) { return Err(fail("not_installed", "native host token is missing; run overseer-browser install")); }
        token = match sys::read_text(&paths.token, 4096) { Some(t) => t.trim().to_string(), None => return Err(fail("native_io_error", "native host token could not be read")) };
    }
    if token.is_empty() { return Err(fail("not_installed", "native host token is empty; run overseer-browser install")); }
    let id = if request_id.is_empty() { format!("cli-{}", sys::random_hex(16)) } else { cmd::checked_request_id(request_id)? };
    let mut request = json!({"version": 1, "kind": "request", "request_id": id, "command": command, "params": params, "token": token});
    if !session_key.is_empty() { protocol::put(&mut request, "session_key", json!(session_key)); }
    let deadline = sys::mono_ms() + timeout_ms;
    let fd = connect(&paths.socket, deadline)?;
    // Whoever answers must be this user before it sees the token.
    let result = if unixsocket::peer_uid(fd) != Some(sys::uid()) {
        Err(fail("native_io_error", "native host socket belongs to another user"))
    } else {
        send_on(fd, command, &request, &id, session_key, mode, deadline)
    };
    unixsocket::close(fd);
    result
}

fn send_on(fd: i64, command: &str, request: &Value, id: &str, session_key: &str, mode: &str, deadline: i64) -> Result<Value, CliError> {
    if !session_key.is_empty() && command != "health.status" {
        // Probed on this connection: old hosts silently drop unknown envelope fields.
        let probe_id = format!("scope-{}", sys::random_hex(16));
        let mut probe = request.clone();
        protocol::put(&mut probe, "request_id", json!(probe_id));
        protocol::put(&mut probe, "command", json!("health.status"));
        protocol::put(&mut probe, "params", json!({"capabilities_only": true}));
        let capability = validate_response(exchange(fd, &probe, deadline)?, &probe_id)?;
        let result = capability["result"].clone();
        if protocol::flag(&capability, "ok") != Some(true) || !result.is_object() || protocol::flag(&result, "multi_session") != Some(true) || protocol::text(&result, "session_key") != session_key {
            return Err(scope_refusal(&capability, mode));
        }
    }
    validate_response(exchange(fd, request, deadline)?, id)
}

// A live supervisor or a listening host socket means a browser this command did not launch.
fn instance_running(paths: &Paths) -> bool {
    isolation::supervisor_alive(&sys::join(&paths.root, "supervisor.running")) || isolation::connected(paths)
}

// Describes a refused scoped command in the managed lane; only an instance this call launched is stopped.
fn managed_failure(e: CliError, paths: &Paths, was_running: bool, start_attempted: bool) -> CliError {
    if e.code != "extension_upgrade_required" { return e; }
    let mut details = if e.details.is_null() { json!({}) } else { e.details.clone() };
    protocol::put(&mut details, "instance_was_running", json!(was_running));
    let suffix = if was_running {
        "The isolated browser was already running and was left running. Coordinate with its session owners before restarting the dedicated browser with an up-to-date installation"
    } else if !start_attempted {
        "This command did not start or stop an isolated browser. Check the installed browser build with overseer-browser doctor before retrying"
    } else {
        let stopped = isolation::stop_instance(paths, 15000).is_ok() && !isolation::connected(paths);
        protocol::put(&mut details, "instance_stopped", json!(stopped));
        if stopped {
            "The isolated browser this command started was stopped. Check the installed browser build with overseer-browser doctor before retrying the start"
        } else {
            "The isolated browser this command started could not be stopped automatically. If it is still open, have its owner quit only that dedicated Chrome instance before retrying"
        }
    };
    CliError { code: e.code, message: format!("{}. {}", e.message, suffix), details: details }
}

pub fn request_once(command: &str, params: &Value, timeout_ms: i64, request_id: &str, session_key: &str) -> Result<Value, CliError> {
    if !session_key.is_empty() { checked_session_key(session_key)?; }
    match runtime::find_active() {
        Err(e) => return Err(fail("active_connection_unavailable", &e)),
        // Relay lifecycle belongs to its owner: its host is never launched or stopped here.
        Ok(Some(relay)) => return send(command, params, timeout_ms, &relay.paths, request_id, session_key, &relay.token, "operator-relay"),
        Ok(None) => {}
    }
    let isolated = isolation::isolated_paths(&runtime::discover());
    let mut lock: i64 = -1;
    if command == "sessions.start" || command == "sessions.stop" {
        if let Err(e) = runtime::ensure_private_directory(&isolated.root) { return Err(fail("isolation_unavailable", &e)); }
        lock = match sys::lock(&sys::join(&isolated.root, "lifecycle.lock"), false) { Ok(fd) => fd, Err(e) => return Err(fail("isolation_unavailable", &e)) };
    }
    let result = managed(command, params, timeout_ms, &isolated, request_id, session_key);
    sys::unlock(lock);
    result
}

fn managed(command: &str, params: &Value, timeout_ms: i64, isolated: &Paths, request_id: &str, session_key: &str) -> Result<Value, CliError> {
    // Decided before ensure_instance: only an instance this call launches is ours.
    let was_running = instance_running(isolated);
    if command == "sessions.start" {
        if let Err(e) = isolation::ensure_instance(isolated, timeout_ms) { return Err(fail("isolation_unavailable", &e)); }
    }
    let response = match send(command, params, timeout_ms, isolated, request_id, session_key, "", "managed-isolated") {
        Ok(r) => r,
        Err(e) => return Err(managed_failure(e, isolated, was_running, command == "sessions.start")),
    };
    if command == "sessions.stop" && protocol::flag(&response, "ok") == Some(true) {
        let active = send("sessions.list", &json!({}), timeout_ms, isolated, "", "", "", "")?;
        let empty = match active["result"].as_array() { Some(a) => a.is_empty(), None => false };
        if protocol::flag(&active, "ok") == Some(true) && empty {
            if let Err(e) = isolation::stop_instance(isolated, 15000) { return Err(fail("isolation_unavailable", &e)); }
        }
    }
    Ok(response)
}

fn coalition_status() -> Value {
    let root = isolation::isolated_paths(&runtime::discover()).root;
    let running = isolation::supervisor_alive(&sys::join(&root, "supervisor.running"));
    isolation::coalition_report(&isolation::read_state(&root), running)
}

fn private_entry(path: &str) -> bool { match sys::stat(path) { Some(i) => i.private(), None => false } }

fn manifest_exists() -> bool {
    let over = sys::env("OVERSEER_BROWSER_MANIFEST").trim().to_string();
    if !over.is_empty() { return sys::is_file(&sys::absolute(&over)); }
    let name = format!("{}.json", protocol::NATIVE_HOST_NAME);
    let base = if sys::is_macos() { sys::join(&sys::home(), "Library/Application Support") }
        else { let c = sys::env("XDG_CONFIG_HOME").trim().to_string(); if c.is_empty() { sys::join(&sys::home(), ".config") } else { c } };
    let dirs: Vec<&str> = if sys::is_macos() { vec!["Google/Chrome", "Google/Chrome for Testing", "Chromium", "BraveSoftware/Brave-Browser", "Microsoft Edge"] }
        else { vec!["google-chrome", "chromium", "BraveSoftware/Brave-Browser", "microsoft-edge"] };
    for d in dirs { if sys::is_file(&sys::join(&base, &format!("{}/NativeMessagingHosts/{}", d, name))) { return true; } }
    false
}

fn local_health() -> Result<Value, CliError> {
    let active = match runtime::find_active() { Ok(a) => a, Err(e) => return Err(fail("active_connection_unavailable", &e)) };
    let relay = active.is_some();
    let paths = match active { Some(a) => a.paths, None => isolation::isolated_paths(&runtime::discover()) };
    let root_ok = sys::is_dir(&paths.root) && private_entry(&paths.root);
    let token_ok = sys::is_file(&paths.token) && runtime::is_private_file(&paths.token);
    let socket_ok = match sys::lstat(&paths.socket) { Some(i) => i.is_socket() && i.private(), None => false };
    let manifest_ok = manifest_exists();
    let mode = if relay { "operator-relay" } else { "managed" };
    let mut checks = json!({"connection_mode": mode,
        "runtime_directory": {"path": paths.root, "ok": root_ok},
        "token": {"ok": token_ok},
        "socket": {"path": paths.socket, "ok": socket_ok},
        "native_manifest": {"ok": manifest_ok},
        "extension_id": protocol::EXTENSION_ID,
        "tcp_listener": false,
        "external_traffic": false});
    let mut all = root_ok && token_ok && socket_ok && manifest_ok;
    let mut isolated_ok = true;
    let mut coalition_hint = String::new();
    if !relay {
        // A manifest on disk says nothing about the isolated instance.
        let report = isolation::health(&paths);
        isolated_ok = protocol::flag(&report, "ok") == Some(true);
        if protocol::flag(&report["coalition"], "ok") == Some(false) { coalition_hint = protocol::text(&report["coalition"], "hint"); }
        protocol::put(&mut checks, "isolated", report);
        all = all && isolated_ok;
    }
    protocol::put(&mut checks, "ok", json!(all));
    let hint = if !coalition_hint.is_empty() { coalition_hint }
        else if socket_ok { "Local host is available".to_string() }
        else if !manifest_ok { "Reinstall the native host manifest, then reload the extension".to_string() }
        else if !isolated_ok { "Isolated Chrome has not loaded OverSeer Browser from the installed extension yet; run overseer-browser sessions start, which loads it, verifies the native port and repairs the instance once. Details: agent-v1/isolation-state.json".to_string() }
        else { "Reload or load the unpacked extension; it reconnects automatically unless Stop reconnecting was selected, in which case reconnect from the popup".to_string() };
    protocol::put(&mut checks, "hint", json!(hint));
    Ok(checks)
}

// An extension older than 0.6.4 ignores `mobile`; never report its window as a phone width.
fn require_mobile(command: &str, params: &Value, payload: Value) -> Value {
    if command != "sessions.start" || protocol::flag(params, "mobile") != Some(true) { return payload; }
    if protocol::flag(&payload, "ok") != Some(true) && protocol::text(&payload["error"], "code") != "invalid_params" { return payload; }
    let result = payload["result"].clone();
    if protocol::flag(&result, "mobile") == Some(true) && result["viewport"].is_object() { return payload; }
    protocol::failure("extension_outdated", "The loaded OverSeer Browser extension is older than 0.6.4 and does not support --mobile. Load the updated extension directory in chrome://extensions (shown by `overseer-browser update`); if a normal-width session started, run `overseer-browser sessions stop`.")
}

fn version_key(value: &str) -> Vec<i64> {
    let mut out: Vec<i64> = Vec::new();
    for part in value.split(".") { if let Ok(n) = part.parse::<i64>() { out.push(n); } }
    out
}

fn extension_hint(loaded: &str) -> Option<Value> {
    if loaded.is_empty() || version_key(loaded) >= version_key(CLI_VERSION) { return None; }
    Some(json!({"loaded": loaded, "installed": CLI_VERSION,
        "hint": "Chrome is running an older extension. Its Reload button rereads only the folder it was loaded from, so run `overseer-browser refresh-extension` (puts this version in that folder), then `overseer-browser --session default extension reload` (0.9.2+ loaded; older ones need one Reload click in chrome://extensions)."}))
}

// A source checkout carries scripts/; an installed runtime uses the installed manager.
fn run_script(action: &str) -> Result<Value, CliError> {
    let install = sys::parent(&sys::parent(&sys::self_path()));
    let name = if sys::is_macos() { "manage-macos.sh" } else { "install-linux.sh" };
    let mut candidates: Vec<String> = Vec::new();
    for root in [install.clone(), sys::parent(&install)] { candidates.push(sys::join(&root, &format!("scripts/{}", name))); }
    if sys::is_macos() { candidates.push(sys::join(&sys::home(), "Library/Application Support/OverSeer/browser/scripts/manage-macos.sh")); }
    else if let Some(source) = sys::read_text(&sys::join(&install, "source-root"), 4096) { candidates.push(sys::join(source.trim(), &format!("scripts/{}", name))); }
    let mut script = String::new();
    for c in &candidates { if script.is_empty() && sys::is_file(c) { script = c.clone(); } }
    if script.is_empty() { return Err(fail("not_installed", &format!("installer script is missing: {}", candidates.join(", ")))); }
    if !sys::is_macos() && action != "install" && action != "update" { return Err(fail("unsupported_platform", &format!("{} is available on macOS only", action))); }
    let mut argv: Vec<String> = vec!["/bin/bash".to_string(), script];
    if sys::is_macos() { argv.push(action.to_string()); }
    let env = sys::with_env(&sys::environment(), "OVERSEER_BROWSER_SELF", &sys::self_path());
    match sys::run(&argv, &env, 300000) {
        Ok(r) => {
            let ok = r.code == 0;
            let out = r.out.trim().to_string();
            let errors = if ok { String::new() } else { out.clone() };
            Ok(json!({"ok": ok, "action": action, "stdout": out, "stderr": errors, "returncode": r.code}))
        }
        Err(e) => Err(fail("installer_failed", &e)),
    }
}

struct Outcome { payload: Value, exit: i32 }
fn done(payload: Value) -> Outcome { Outcome { payload: payload, exit: -1 } }

fn from_update(e: updates::UpdateError) -> CliError { fail(&e.code, &e.message) }

fn handle_update(args: &Vec<String>) -> Result<Outcome, CliError> {
    let mut modes: Vec<String> = Vec::new();
    for flag in cmd::words("--check --skip --auto --auto-check --rollback") { if args.contains(&flag) { modes.push(flag); } }
    let bad = Outcome { payload: protocol::failure("usage", &format!("usage: overseer-browser {}", UPDATE_USAGE)), exit: 2 };
    if modes.len() > 1 { return Ok(bad); }
    let mode = if modes.is_empty() { String::new() } else { modes[0].clone() };
    let mut value = String::new();
    let mut has_value = false;
    if mode == "--auto" || mode == "--auto-check" {
        for i in 0..args.len() { if args[i] == mode && i + 1 < args.len() { value = args[i + 1].clone(); has_value = true; } }
    }
    let expected: usize = if has_value { 2 } else if !mode.is_empty() { 1 } else { 0 };
    if args.len() != expected { return Ok(bad); }
    let io = |e: String| fail("native_io_error", &e);
    if mode == "--check" {
        let state = updates::check_now(CLI_VERSION).map_err(io)?;
        let result = updates::report(CLI_VERSION, &state);
        let kind = protocol::text(&result, "state");
        let exit: i32 = if kind == "available" { 10 } else if kind == "failed" { 1 } else { 0 };
        return Ok(Outcome { payload: json!({"ok": kind != "failed", "result": result}), exit: exit });
    }
    if mode == "--skip" {
        let mut state = updates::load_state();
        if state.latest.is_empty() || updates::due(&state) { state = updates::check_now(CLI_VERSION).map_err(io)?; }
        if !updates::is_newer(&state.latest, CLI_VERSION) { return Ok(done(json!({"ok": true, "result": {"skipped": null, "message": "no newer release to skip"}}))); }
        state.skip = state.latest.clone();
        updates::save_state(&state).map_err(io)?;
        return Ok(done(json!({"ok": true, "result": {"skipped": state.latest}})));
    }
    if mode == "--auto" || mode == "--auto-check" {
        if value == "on" || value == "off" {
            let mut state = updates::load_state();
            if mode == "--auto" { state.auto = value == "on"; state.asked = true; } else { state.checks = value == "on"; }
            updates::save_state(&state).map_err(io)?;
        } else if value != "status" {
            return Ok(bad);
        }
        let state = updates::load_state();
        let skipped = if state.skip.is_empty() { Value::Null } else { json!(state.skip) };
        return Ok(done(json!({"ok": true, "result": {"auto": state.auto, "checks": updates::automatic_checks(), "skipped": skipped,
            "last_error": state.auto_error, "state_file": sys::join(&updates::cache_dir(), "update-check.json")}})));
    }
    if mode == "--rollback" {
        let restored = updates::restore_previous("").map_err(from_update)?;
        if restored.is_empty() { return Err(fail("rollback_unavailable", "no previous version is kept for rollback")); }
        return Ok(done(json!({"ok": true, "result": {"restored": restored}})));
    }
    if updates::install_kind(CLI_VERSION) == "source" { return Ok(done(run_script("update")?)); }
    let result = updates::run_update(CLI_VERSION).map_err(from_update)?;
    Ok(done(json!({"ok": true, "result": result})))
}

#[derive(Clone)]
struct Options { session: String, timeout_ms: i64, request_id: String, tab_id: i64, max_nodes: i64, wait_until: String, keep: bool }

fn handle_dom(args: &Vec<String>, o: &Options) -> Result<Outcome, CliError> {
    if o.session.is_empty() { return Err(usage("dom requires an owned --session")); }
    if o.max_nodes > 0 || !o.wait_until.is_empty() { return Err(usage("dom has fixed bounds; --max-nodes and --wait-until do not apply")); }
    let data = match crate::domq::parse(args) {
        Ok(d) => d,
        Err(e) => return Ok(done(protocol::failure("usage", &e.chars().take(512).collect::<String>()))),
    };
    let mut params = json!({"query": data});
    cmd::apply_targeting("dom.query", &mut params, o.tab_id, 0, "")?;
    let response = request_once("dom.query", &params, o.timeout_ms, &o.request_id, &o.session)?;
    if !response.is_object() || protocol::flag(&response, "ok").is_none() { return Ok(done(protocol::failure("invalid_response", "Expected dom.query response envelope."))); }
    if protocol::flag(&response, "ok") != Some(true) {
        if !protocol::is_text(&response["error"], "code") { return Ok(done(protocol::failure("invalid_response", "Expected dom.query error envelope."))); }
        let code = protocol::text(&response["error"], "code");
        if code == "unsupported_command" || code == "unknown_command" {
            return Ok(done(protocol::failure("extension_upgrade_required", "Reload the extension with dom.query support (0.6.0+); no evaluate fallback is permitted.")));
        }
        return Ok(done(response));
    }
    let result = response["result"].clone();
    if protocol::flag(&result, "ok").is_none() { return Ok(done(protocol::failure("invalid_response", "Expected DOM query result envelope."))); }
    Ok(done(result))
}

fn handle_record(args: &Vec<String>, o: &Options) -> Result<Outcome, CliError> {
    if !o.request_id.is_empty() || o.tab_id > 0 || o.max_nodes > 0 || !o.wait_until.is_empty() {
        return Err(usage("record targets the selected owned tab; composition targeting flags do not apply"));
    }
    if o.session.is_empty() { return Err(usage("record requires --session")); }
    let action = if args.is_empty() { "status".to_string() } else { args[0].clone() };
    let text = "record start|restart [FPS SECONDS MAX_BYTES] | status | stop [FILE.webm|FILE.mp4] | clear";
    let command = format!("record.{}", action);
    if action == "start" || action == "restart" {
        if args.len() != 1 && args.len() != 4 { return Err(fail("recording_error", "record start|restart [FPS SECONDS MAX_BYTES]")); }
        let mut params = json!({});
        if args.len() == 4 {
            let keys = cmd::words("fps seconds max_bytes");
            for i in 0..3 {
                let n = match args[i + 1].trim().parse::<i64>() { Ok(n) => n, Err(_) => return Err(fail("recording_error", &format!("expected integer, got '{}'", args[i + 1]))) };
                protocol::put(&mut params, &keys[i], json!(n));
            }
        }
        return Ok(done(request_once(&command, &params, o.timeout_ms, "", &o.session)?));
    }
    if action == "stop" && args.len() == 2 {
        let io = |e: String| fail("recording_error", &e);
        let mut tracked = temp::reserve(&args[1], o.keep, 67108864, 1).map_err(io)?;
        let bound = evidence::Bound { session_key: o.session.clone(), timeout_ms: o.timeout_ms };
        let exported = evidence::export(&bound, &args[1], &mut tracked);
        if let Some(t) = &tracked { temp::finish(t).map_err(io)?; }
        let mut payload = exported?;
        let mut result = payload["result"].clone();
        temp::add_metadata(&mut result, &args[1], o.keep);
        protocol::put(&mut payload, "result", result);
        return Ok(done(payload));
    }
    if (action == "status" || action == "stop" || action == "clear") && args.len() <= 1 {
        return Ok(done(request_once(&command, &json!({}), o.timeout_ms, "", &o.session)?));
    }
    Err(fail("recording_error", text))
}

fn handle_evidence(command: &str, args: &Vec<String>, o: &Options) -> Result<Outcome, CliError> {
    if !o.request_id.is_empty() || o.max_nodes > 0 || !o.wait_until.is_empty() {
        return Err(usage("composition commands do not accept --request-id, --max-nodes or --wait-until"));
    }
    let bound = evidence::Bound { session_key: o.session.clone(), timeout_ms: o.timeout_ms };
    if command == "doctor" {
        cmd::exact(args, 0, "doctor")?;
        if o.tab_id > 0 { return Err(usage("--tab-id does not apply to doctor")); }
        let mut payload = evidence::doctor(&bound, CLI_VERSION);
        let mut result = payload["result"].clone();
        protocol::put(&mut result, "coalition", coalition_status());
        protocol::put(&mut payload, "result", result);
        return Ok(done(payload));
    }
    if o.session.is_empty() { return Err(usage("evidence capture requires --session or automatic session identity")); }
    let mut frames: i64 = 0;
    let mut interval: f64 = 2.0;
    let directory;
    if command == "qa" {
        cmd::exact(args, 2, "qa pack DIR")?;
        if args[0] != "pack" { return Err(usage("usage: qa pack DIR")); }
        directory = args[1].clone();
    } else {
        cmd::exact(args, 3, "timelapse DIR FRAMES INTERVAL_SECONDS")?;
        directory = args[0].clone();
        frames = cmd::integer(&args[1], 1, 120)?;
        interval = match args[2].trim().parse::<f64>() { Ok(n) => n, Err(_) => return Err(usage("interval must be 2-30 seconds")) };
        if !(interval >= 2.0 && interval <= 30.0) { return Err(usage("interval must be 2-30 seconds (at most 0.5 FPS)")); }
    }
    let byte_budget: i64 = if frames > 0 { 134217728 } else { 12582912 };
    let count_budget: i64 = if frames > 0 { 2 * frames + 2 } else { 7 };
    let io = |e: String| fail("error", &e);
    let mut tracked = temp::reserve(&directory, o.keep, byte_budget, count_budget).map_err(io)?;
    let collected = evidence::collect(&directory, bound, CLI_VERSION, o.tab_id, frames, interval, byte_budget, &mut tracked);
    if let Some(t) = &tracked { temp::finish(t).map_err(io)?; }
    let mut payload = match collected {
        Ok(p) => p,
        Err(e) => return Err(fail(if e.starts_with("cannot create") { "native_io_error" } else { "error" }, &e)),
    };
    let mut result = payload["result"].clone();
    protocol::put(&mut result, "expires_unix", temp::expires(&directory, o.keep));
    protocol::put(&mut payload, "result", result);
    Ok(done(payload))
}

fn handle_upload(given: &Vec<String>, o: &Options) -> Result<Outcome, CliError> {
    let via = given.contains(&"--via".to_string());
    let mut args: Vec<String> = Vec::new();
    for a in given { if a != "--via" { args.push(a.clone()); } }
    cmd::require(&args, 2, "upload [--via] REF PATH [PATH...]")?;
    if o.max_nodes > 0 { return Err(usage("--max-nodes applies only to snapshot and observe")); }
    if !o.wait_until.is_empty() { return Err(usage("--wait-until does not apply to upload")); }
    let reference = args[0].clone();
    let mut paths: Vec<String> = Vec::new();
    for i in 1..args.len() { paths.push(sys::expand(&args[i])); }
    if paths.len() > cmd::MAX_UPLOAD_FILES { return Err(fail("invalid_upload", "upload accepts 1-16 files")); }
    let plan = cmd::plan_upload(&paths, &reference)?;
    let id = format!("upload-{}", sys::random_hex(16));
    let total = plan.len() as i64;
    let mut payload = Value::Null;
    for file in 0..plan.len() {
        for index in 0..plan[file].chunks {
            let mut chunk = cmd::upload_chunk(&plan[file], &id, index, &reference, file as i64, total)?;
            if o.tab_id > 0 { protocol::put(&mut chunk, "tab_id", json!(o.tab_id)); }
            if via { protocol::put(&mut chunk, "via", json!(true)); }
            payload = request_once("upload", &chunk, o.timeout_ms, &o.request_id, &o.session)?;
            if protocol::flag(&payload, "ok") != Some(true) { return Ok(done(payload)); }
        }
    }
    Ok(done(payload))
}

fn handle_screenshot(command: &str, args: &Vec<String>, o: &Options) -> Result<Outcome, CliError> {
    let page = command == "screenshot";
    if page && args.len() > 1 { return Err(usage("usage: overseer-browser screenshot [PATH]")); }
    if !page && args.len() > 2 { return Err(usage("usage: overseer-browser screenshot-element REF [PATH]")); }
    let mut mapping: Vec<String> = Vec::new();
    if !page && !args.is_empty() { mapping.push(args[0].clone()); }
    let request = cmd::map_command(command, &mapping, -1, "")?;
    let at: usize = if page { 0 } else { 1 };
    let output = if args.len() > at { sys::expand(&args[at]) } else { temp::default_screenshot() };
    let mut params = request.params;
    protocol::put(&mut params, "format", json!(cmd::output_format(&output)?));
    cmd::apply_targeting(&request.command, &mut params, o.tab_id, o.max_nodes, &o.wait_until)?;
    let response = request_once(&request.command, &params, o.timeout_ms, &o.request_id, &o.session)?;
    let io = |e: String| fail("error", &e);
    let mut depth: i64 = 1;
    let mut up = sys::absolute(&output);
    while up != "/" { up = sys::parent(&up); depth += 1; }
    let mut tracked = temp::reserve(&output, o.keep, 870400, depth).map_err(io)?;
    let written = cmd::materialize(&response, &output, &mut tracked);
    if let Some(t) = &tracked { temp::finish(t).map_err(io)?; }
    let mut payload = written?;
    if protocol::flag(&payload, "ok") == Some(true) && payload["result"].is_object() {
        let mut result = payload["result"].clone();
        temp::add_metadata(&mut result, &output, o.keep);
        protocol::put(&mut payload, "result", result);
    }
    Ok(done(payload))
}

fn dispatch(command: &str, args: &Vec<String>, o: &Options, slot: i64, operand: &str) -> Result<Outcome, CliError> {
    match command {
        "dom" => handle_dom(args, o),
        "record" => handle_record(args, o),
        "qa" | "doctor" | "timelapse" => handle_evidence(command, args, o),
        "update" => handle_update(args),
        "install" | "uninstall" | "refresh-extension" => {
            cmd::exact(args, 0, command)?;
            let payload = run_script(command)?;
            if command == "uninstall" && protocol::flag(&payload, "ok") == Some(true) { updates::remove_state(); }
            Ok(done(payload))
        }
        "health" => { cmd::exact(args, 0, "health")?; Ok(done(local_health()?)) }
        "status" => {
            cmd::exact(args, 0, "status")?;
            let mut payload = local_health()?;
            protocol::put(&mut payload, "mode", json!("local-native"));
            if protocol::flag(&payload, "ok") == Some(true) {
                match request_once("health.status", &json!({}), o.timeout_ms, &o.request_id, &o.session) {
                    Err(e) => {
                        protocol::put(&mut payload, "ok", json!(false));
                        protocol::put(&mut payload, "extension", json!({"ok": false, "error": {"code": e.code, "message": e.message}}));
                    }
                    Ok(response) => {
                        if protocol::flag(&response, "ok") == Some(true) && response["result"].is_object() {
                            let mut extension = response["result"].clone();
                            protocol::put(&mut extension, "ok", json!(true));
                            let hint = extension_hint(&protocol::text(&extension, "extension_version"));
                            protocol::put(&mut payload, "extension", extension);
                            if let Some(h) = hint { protocol::put(&mut payload, "extension_update", h); }
                        } else {
                            protocol::put(&mut payload, "ok", json!(false));
                            let e = match response.get("error") { Some(e) => e.clone(), None => json!({"code": "invalid_response", "message": "Extension status was unavailable."}) };
                            protocol::put(&mut payload, "extension", json!({"ok": false, "error": e}));
                        }
                    }
                }
            }
            Ok(done(payload))
        }
        "upload" => handle_upload(args, o),
        "screenshot" | "screenshot-element" | "element-screenshot" => handle_screenshot(command, args, o),
        _ => {
            let request = cmd::map_command(command, args, slot, operand)?;
            let mut params = request.params;
            cmd::apply_targeting(&request.command, &mut params, o.tab_id, o.max_nodes, &o.wait_until)?;
            let mut timeout_ms = o.timeout_ms;
            if request.command == "navigate" || request.command == "tabs.create" || request.command == "batch" {
                let started = sys::mono_ms();
                let mut scope = crate::qa::scope(&o.session, timeout_ms);
                params = scope.prepare(&request.command, &params)?;
                timeout_ms -= sys::mono_ms() - started;
                if timeout_ms <= 0 { return Err(fail("qa_scope_unverified", "QA preparation exceeded the command timeout.")); }
            }
            let payload = request_once(&request.command, &params, timeout_ms, &o.request_id, &o.session)?;
            Ok(done(require_mobile(&request.command, &params, payload)))
        }
    }
}

fn render(payload: &Value) -> bool { sys::out_line(&payload.to_string()) }
fn refuse(e: &CliError) -> i32 { render(&envelope(e)); 2 }

// Removes `name VALUE` from raw: Ok(None) when absent, Err when the value is missing.
fn take(raw: &mut Vec<String>, name: &str, missing: &str) -> Result<Option<String>, CliError> {
    let mut at: i64 = -1;
    for i in 0..raw.len() { if at < 0 && raw[i] == name { at = i as i64; } }
    if at < 0 { return Ok(None); }
    if at as usize + 1 >= raw.len() { return Err(usage(missing)); }
    let value = raw[at as usize + 1].clone();
    raw.remove(at as usize + 1);
    raw.remove(at as usize);
    Ok(Some(value))
}

struct Parsed { args: Vec<String>, options: Options, slot: i64, operand: String }

fn parse(mut raw: Vec<String>, slot: i64, operand: &str, keep: bool) -> Result<Parsed, CliError> {
    let mut explicit = String::new();
    let mut count = 0;
    for a in &raw { if a == "--session" { count += 1; } }
    if count > 1 { return Err(usage("--session must be supplied only once")); }
    if let Some(v) = take(&mut raw, "--session", "--session requires a key")? { explicit = checked_session_key(&v)?; }
    let session = resolve_session_key(&explicit)?;
    let mut o = Options { session: session, timeout_ms: 30000, request_id: String::new(), tab_id: 0, max_nodes: 0, wait_until: String::new(), keep: keep };
    if let Some(v) = take(&mut raw, "--timeout", "--timeout requires seconds")? {
        let seconds = match v.trim().parse::<f64>() { Ok(s) => s, Err(_) => return Err(usage("timeout must be a finite positive number")) };
        o.timeout_ms = checked_timeout(seconds)?;
    }
    if let Some(v) = take(&mut raw, "--request-id", "--request-id requires an ID")? { o.request_id = cmd::checked_request_id(&v)?; }
    if let Some(v) = take(&mut raw, "--tab-id", "--tab-id requires a tab ID")? { o.tab_id = cmd::positive(&v)?; }
    if let Some(v) = take(&mut raw, "--max-nodes", "--max-nodes requires a node count")? { o.max_nodes = cmd::integer(&v, 1, 500)?; }
    if let Some(v) = take(&mut raw, "--wait-until", "--wait-until requires load or interactive")? {
        if v != "load" && v != "interactive" { return Err(usage("--wait-until must be load or interactive")); }
        o.wait_until = v;
    }
    Ok(Parsed { args: raw, options: o, slot: slot, operand: operand.to_string() })
}

// Update housekeeping after the result is printed; it never changes output or exit.
fn after_command(command: &str, ok: bool, json_output: bool) {
    if cmd::one_of("update install uninstall help version health status", command) { return; }
    if ok { updates::prune_previous(CLI_VERSION, true); }
    if updates::notices_allowed(json_output) {
        updates::emit_notice(&updates::notice(CLI_VERSION));
        updates::start_background_check(CLI_VERSION, false);
    }
}

pub fn run(given: &Vec<String>) -> i32 {
    let json_output = given.contains(&"--json".to_string()) || given.contains(&"--raw-json".to_string());
    if let Some(help) = help_payload(given) { render(&help); return 0; }
    let split = match cmd::split_opaque(given) { Ok(s) => s, Err(e) => return refuse(&e) };
    let words = cmd::without_global(&split.raw);
    let mut options = String::new();
    if !words.is_empty() {
        let mut rest: Vec<String> = Vec::new();
        for i in 1..words.len() { rest.push(words[i].clone()); }
        options = cmd::command_options(&words[0], &rest);
    }
    let allowed = format!("{} {} {}", cmd::GLOBAL_FLAGS, cmd::GLOBAL_VALUES, options);
    if let Err(e) = cmd::reject_unknown(&split.raw, &allowed) { return refuse(&e); }
    let keep = split.raw.contains(&"--keep".to_string());
    let mut raw: Vec<String> = Vec::new();
    for a in &split.raw { if a != "--keep" && a != "--json" && a != "--raw-json" { raw.push(a.clone()); } }
    if raw.len() == 1 && (raw[0] == "--version" || raw[0] == "version") {
        render(&json!({"ok": true, "result": {"cli_version": CLI_VERSION}}));
        return 0;
    }
    let parsed = match parse(raw, split.slot, &split.operand, keep) { Ok(p) => p, Err(e) => return refuse(&e) };
    if parsed.args.is_empty() {
        if let Some(help) = help_payload(&Vec::new()) { render(&help); }
        return 0;
    }
    let command = parsed.args[0].clone();
    let mut args: Vec<String> = Vec::new();
    for i in 1..parsed.args.len() { args.push(parsed.args[i].clone()); }
    let outcome = match dispatch(&command, &args, &parsed.options, parsed.slot, &parsed.operand) { Ok(o) => o, Err(e) => done(envelope(&e)) };
    // A consumer that closed stdout ends the command quietly.
    if !render(&outcome.payload) { return 1; }
    let ok = protocol::flag(&outcome.payload, "ok") == Some(true);
    after_command(&command, ok, json_output);
    if outcome.exit >= 0 { return outcome.exit; }
    if ok { 0 } else { 1 }
}

// Selects an existing owned relay without changing hosts, manifests or sessions.
pub fn select_relay(root: &str) -> i32 {
    match select(&sys::resolve(root)) {
        Ok(v) => { sys::out_line(&v.to_string()); 0 }
        Err(e) => { sys::err_line(&json!({"ok": false, "error": e}).to_string()); 1 }
    }
}

fn select(root: &str) -> Result<Value, String> {
    if !runtime::private_entry(root, "runtime directory")?.is_dir() { return Err("runtime root must be a private directory".to_string()); }
    let paths = runtime::paths_in(root);
    if !runtime::private_entry(&paths.socket, "socket")?.is_socket() { return Err("runtime socket is not a Unix socket".to_string()); }
    let token = runtime::trimmed_token(&runtime::read_private(&paths.token, 4096, "token")?)?;
    let response = match send("health.status", &json!({}), 10000, &paths, "", "", &token, "") { Ok(r) => r, Err(e) => return Err(e.message) };
    let health = response["result"].clone();
    if protocol::flag(&response, "ok") != Some(true) || protocol::flag(&health, "connected") != Some(true) || protocol::flag(&health, "multi_session") != Some(true) {
        return Err("relay must be connected and advertise multi-session support".to_string());
    }
    let destination = runtime::save_descriptor(root, &token)?;
    Ok(json!({"ok": true, "mode": "operator-relay", "runtime_root": root, "descriptor": destination}))
}

#[test]
fn help_wins_and_names_usage() {
    let line = |s: &str| help_payload(&cmd::words(s)).unwrap()["result"]["usage"].as_str().unwrap().to_string();
    assert_eq!(line("help tabs create"), "overseer-browser tabs create [URL] [--user-window] [--focus]");
    assert_eq!(line("sessions start --help"), "overseer-browser sessions start [NAME] [--mobile [--width PX] [--height PX]] [--user-window]");
    assert!(help_payload(&cmd::words("fill osr-1 help")).is_none());
    for c in cmd::words(COMMANDS) { assert_eq!(line(&format!("help {}", c)).starts_with("overseer-browser COMMAND"), false); }
}

#[test]
fn session_keys_are_derived() {
    assert_eq!(resolve_session_key("a.b").unwrap(), "a.b");
    assert!(resolve_session_key("a b").is_err());
    assert_eq!(agent_key("x").len(), 38);
}

#[test]
fn timeouts_are_bounded() {
    assert_eq!(checked_timeout(0.0001).unwrap(), 200);
    assert_eq!(checked_timeout(9999.0).unwrap(), 300000);
    assert!(checked_timeout(0.0).is_err());
}
