// Chrome native-messaging host and private Unix control socket. Chrome speaks little-endian
// frames on stdin/stdout; the CLI speaks big-endian frames on the socket. No TCP listener.
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, mpsc};
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::Duration;
use crate::sys;
use crate::protocol;
use crate::runtime::{self, Paths};

pub const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_PENDING: usize = 128;
const MAX_CLIENT_REQUEST_IDS: usize = 4096;
const MAX_ABANDONED_REQUEST_IDS: usize = 16384;

#[derive(Clone)]
struct Pending { client: i64, deadline: i64, session: String }

struct State {
    pending: HashMap<String, Pending>,
    clients: HashMap<i64, i64>,
    seen: HashMap<i64, HashSet<String>>,
    abandoned: HashSet<String>,
    order: VecDeque<String>,
    multi_session: bool,
    stop: bool,
}

#[derive(Clone)]
struct Host {
    state: Arc<Mutex<State>>,
    native: Arc<Mutex<i64>>,
    replies: Arc<Mutex<i64>>,
    wake: mpsc::Sender<i64>,
    token: String,
    timeout_ms: i64,
    ultravox: String,
}

fn error(code: &str, message: &str) -> Value {
    json!({"code": code.chars().take(protocol::MAX_ERROR_CODE).collect::<String>(), "message": message.chars().take(protocol::MAX_ERROR_TEXT).collect::<String>()})
}

fn normalised(value: &Value) -> Value {
    if value.is_object() && protocol::is_text(value, "code") && protocol::is_text(value, "message") {
        let code = protocol::text(value, "code");
        let message = protocol::text(value, "message");
        if !code.is_empty() && !message.is_empty() {
            let mut clean = error(&code, &message);
            for field in ["reason", "fallback"] {
                if protocol::is_text(value, field) {
                    protocol::put(&mut clean, field, json!(protocol::text(value, field).chars().take(protocol::MAX_ERROR_TEXT).collect::<String>()));
                }
            }
            return clean;
        }
    }
    error("extension_error", "extension returned an invalid error")
}

fn error_code(message: &str) -> &str {
    let lowered = message.to_lowercase();
    if lowered.contains("auth") { "unauthorized" } else if lowered.contains("request_id") { "invalid_request" } else { "protocol_error" }
}

impl Host {
    // Ok(false) means the channel is gone; Err means the frame was too large.
    fn write_native(&self, message: &Value) -> Result<bool, String> {
        let payload = protocol::encode_frame(message, true)?;
        let _guard = self.native.lock().unwrap();
        Ok(sys::write_fd(1, &payload))
    }

    fn stop(&self) { self.state.lock().unwrap().stop = true; }
    fn stopped(&self) -> bool { self.state.lock().unwrap().stop }

    fn write_native_safely(&self, message: &Value) {
        match self.write_native(message) {
            Ok(true) => {}
            Ok(false) => self.stop(),
            Err(_) => {
                let fallback = json!({"version": 1, "kind": "error", "error": {"code": "protocol_error", "message": "native outbound frame exceeds the size limit"}});
                match self.write_native(&fallback) { Ok(true) => {} _ => self.stop() }
            }
        }
    }

    fn send(&self, client: i64, response: &Value) {
        let fd = match self.state.lock().unwrap().clients.get(&client) { Some(f) => *f, None => return };
        let frame = match protocol::encode_frame(response, false) {
            Ok(f) => f,
            Err(_) => {
                let id = protocol::text(response, "request_id");
                let small = json!({"version": 1, "kind": "response", "request_id": id, "ok": false, "error": error("protocol_error", "response exceeds the frame size limit")});
                protocol::encode_frame(&small, false).unwrap()
            }
        };
        let _guard = self.replies.lock().unwrap();
        if unixsocket::write_all(fd, &frame, 5000).is_err() { sys::shutdown(fd); }
    }

    fn refuse(&self, client: i64, id: &str, code: &str, message: &str) {
        self.send(client, &json!({"version": 1, "kind": "response", "request_id": id, "ok": false, "error": error(code, message)}));
    }

    fn route_request(&self, client: i64, message: &Value) {
        let raw = protocol::text(message, "request_id");
        let mut id = if protocol::valid_id(&raw) { raw } else { String::new() };
        if protocol::text(message, "command") == "dom.query" && protocol::same_secret(&protocol::text(message, "token"), &self.token) {
            let params = message["params"].clone();
            let mut problem = String::new();
            if !protocol::has(message, "session_key") || !protocol::keys_within(&params, "tab_id query") {
                problem = "dom.query requires explicit session scope and only query/tab_id".to_string();
            } else if protocol::has(&params, "tab_id") && match protocol::int(&params, "tab_id") { Some(n) => n < 0, None => true } {
                problem = "invalid tab_id".to_string();
            } else if let Err(e) = crate::domq::validate_query(&params["query"]) {
                problem = e;
            }
            if !problem.is_empty() { self.refuse(client, &id, "invalid_params", &problem); return; }
        }
        let request = match protocol::validate_request(message, &self.token) {
            Ok(r) => r,
            Err(e) => { self.refuse(client, &id, error_code(&e), &e); return; }
        };
        id = protocol::text(&request, "request_id");
        let scoped = protocol::has(&request, "session_key");
        let mut refusal: (String, String) = (String::new(), String::new());
        {
            let mut s = self.state.lock().unwrap();
            if scoped && protocol::text(&request, "command") != "health.status" && !s.multi_session {
                refusal = ("extension_upgrade_required".to_string(), "Reload OverSeer Browser 0.4.0+ before using scoped browser control".to_string());
            } else if s.abandoned.contains(&id) {
                refusal = ("duplicate_request".to_string(), "request_id was abandoned on a previous connection".to_string());
            } else {
                let mut seen: HashSet<String> = match s.seen.get(&client) { Some(x) => x.clone(), None => HashSet::new() };
                if seen.contains(&id) {
                    refusal = ("duplicate_request".to_string(), "request_id was already used on this connection".to_string());
                } else if seen.len() >= MAX_CLIENT_REQUEST_IDS {
                    refusal = ("request_id_exhausted".to_string(), "connection request ID limit reached".to_string());
                } else {
                    seen.insert(id.clone());
                    s.seen.insert(client, seen);
                    if s.pending.len() >= MAX_PENDING {
                        refusal = ("busy".to_string(), "too many pending requests".to_string());
                    } else if s.pending.contains_key(&id) {
                        refusal = ("duplicate_request".to_string(), "request_id is already pending".to_string());
                    } else {
                        s.pending.insert(id.clone(), Pending { client: client, deadline: sys::mono_ms() + self.timeout_ms, session: protocol::text(&request, "session_key") });
                    }
                }
            }
        }
        if !refusal.0.is_empty() { self.refuse(client, &id, &refusal.0, &refusal.1); return; }
        let _ = self.wake.send(1);
        let failed = match self.write_native(&request) {
            Ok(true) => return,
            Ok(false) => ("native_disconnected", "native output disconnected".to_string()),
            Err(e) => ("request_too_large", e),
        };
        self.state.lock().unwrap().pending.remove(&id);
        self.refuse(client, &id, failed.0, &failed.1);
    }

    fn route_response(&self, message: &Value) {
        let id = protocol::text(message, "request_id");
        let client = {
            let mut s = self.state.lock().unwrap();
            match s.pending.remove(&id) {
                Some(p) => p.client,
                None => { s.abandoned.remove(&id); return; }
            }
        };
        if protocol::flag(message, "ok") == Some(true) {
            let result = match message.get("result") { Some(r) => r.clone(), None => Value::Null };
            self.send(client, &json!({"version": 1, "kind": "response", "request_id": id, "ok": true, "result": result}));
        } else {
            self.send(client, &json!({"version": 1, "kind": "response", "request_id": id, "ok": false, "error": normalised(&message["error"])}));
        }
    }

    fn abandon(&self, id: &str) {
        let mut s = self.state.lock().unwrap();
        if s.abandoned.insert(id.to_string()) { s.order.push_back(id.to_string()); }
        while s.order.len() > MAX_ABANDONED_REQUEST_IDS {
            if let Some(old) = s.order.pop_front() { s.abandoned.remove(&old); }
        }
    }

    fn cancel_extension(&self, id: &str, session: &str) {
        let mut message = json!({"version": 1, "kind": "request", "request_id": format!("cancel-{}", sys::random_hex(16)), "command": "cancel", "params": {"request_id": id}});
        if !session.is_empty() { protocol::put(&mut message, "session_key", json!(session)); }
        let _ = self.write_native(&message);
    }

    fn take_pending(&self, client: i64, expired_at: i64) -> Vec<(String, Pending)> {
        let mut s = self.state.lock().unwrap();
        let mut stale: Vec<(String, Pending)> = Vec::new();
        for (id, p) in s.pending.iter() {
            if (client >= 0 && p.client == client) || (expired_at >= 0 && p.deadline <= expired_at) { stale.push((id.clone(), p.clone())); }
        }
        for item in &stale { s.pending.remove(&item.0); }
        stale
    }

    fn client_loop(&self, client: i64, fd: i64) {
        while !self.stopped() {
            let header = match unixsocket::read_exact(fd, 4, -1) { Ok(h) => h, Err(_) => break };
            let size = match protocol::frame_length(&header, false) {
                Ok(n) => n,
                Err(e) => { self.refuse(client, "", "protocol_error", &e); break; }
            };
            let payload = match unixsocket::read_exact(fd, size, 30000) {
                Ok(p) => p,
                Err(_) => { self.refuse(client, "", "protocol_error", "truncated frame"); break; }
            };
            match protocol::decode_payload(&payload) {
                Ok(message) => self.route_request(client, &message),
                Err(e) => { self.refuse(client, "", "protocol_error", &e); break; }
            }
        }
        {
            let mut s = self.state.lock().unwrap();
            s.clients.remove(&client);
            s.seen.remove(&client);
        }
        unixsocket::close(fd);
        let dropped = self.take_pending(client, -1);
        for item in &dropped { self.abandon(&item.0); }
        if !self.stopped() { for item in &dropped { self.cancel_extension(&item.0, &item.1.session); } }
    }

    fn expire(&self) {
        let expired = self.take_pending(-1, sys::mono_ms());
        for item in &expired {
            self.abandon(&item.0);
            self.refuse(item.1.client, &item.0, "timeout", "request timed out");
            if !self.stopped() { self.cancel_extension(&item.0, &item.1.session); }
        }
    }

    fn next_wait(&self) -> i64 {
        let s = self.state.lock().unwrap();
        let mut next: i64 = sys::mono_ms() + 30000;
        for (_, p) in s.pending.iter() { if p.deadline < next { next = p.deadline; } }
        let wait = next - sys::mono_ms();
        if wait < 1 { 1 } else { wait }
    }

    fn private_socket(path: &str) -> bool {
        let up = match sys::lstat(&sys::parent(path)) { Some(i) => i, None => return false };
        let sock = match sys::lstat(path) { Some(i) => i, None => return false };
        up.is_dir() && sock.is_socket() && up.private() && sock.private()
    }

    fn forward_meeting(&self, payload: &Value) -> bool {
        let clean = match protocol::validate_meeting_payload(payload) { Ok(c) => c, Err(_) => return false };
        if self.ultravox.is_empty() || !Host::private_socket(&self.ultravox) { return false; }
        let fd = match unixsocket::connect(&self.ultravox, 250) { Ok(f) => f, Err(_) => return false };
        let id = protocol::text(&clean, "detection_id");
        let request = json!({"version": 1, "requestId": id, "command": "meeting_detected", "detection": clean});
        let ok = exchange(fd, &request, 250);
        unixsocket::close(fd);
        match ok {
            Some(response) => match protocol::validate_meeting_response(&response, &id) { Ok(b) => b, Err(_) => false },
            None => false,
        }
    }

    fn native_loop(&self) {
        while !self.stopped() {
            let mut header: Vec<u8> = Vec::new();
            let got = sys::read_exact(0, 4, &mut header);
            if got == 0 { return; }
            let mut problem = String::new();
            let mut message = Value::Null;
            if got < 0 {
                problem = "truncated frame".to_string();
            } else {
                match protocol::frame_length(&header, true) {
                    Ok(size) => {
                        let mut payload: Vec<u8> = Vec::new();
                        if sys::read_exact(0, size, &mut payload) != 1 {
                            problem = "truncated frame".to_string();
                        } else {
                            match protocol::decode_payload(&payload) { Ok(v) => message = v, Err(e) => problem = e }
                        }
                    }
                    Err(e) => problem = e,
                }
            }
            if !problem.is_empty() {
                self.write_native_safely(&json!({"version": 1, "kind": "error", "error": error("protocol_error", &problem)}));
                return;
            }
            let message = match protocol::validate_extension_message(&message) {
                Ok(m) => m,
                Err(e) => { self.write_native_safely(&json!({"version": 1, "kind": "error", "error": error(error_code(&e), &e)})); continue; }
            };
            let kind = protocol::text(&message, "kind");
            if kind == "handshake" || kind == "hello" {
                let mut multi = false;
                if let Some(list) = message["capabilities"].as_array() { for c in list { if c.as_str() == Some("multi_session") { multi = true; } } }
                self.state.lock().unwrap().multi_session = multi;
                self.write_native_safely(&json!({"version": 1, "kind": "handshake_ack", "host_version": HOST_VERSION, "ok": true,
                    "extension_id": protocol::EXTENSION_ID, "capabilities": ["local_control", "meeting_detection", "multi_session"]}));
            } else if kind == "update_check" {
                let result = crate::updates::popup(HOST_VERSION, &protocol::text(&message, "action"));
                self.write_native_safely(&json!({"version": 1, "kind": "update_status", "request_id": protocol::text(&message, "request_id"), "result": result}));
            } else if kind == "response" {
                self.route_response(&message);
            } else if kind == "meeting_detected" {
                let delivered = self.forward_meeting(&message["payload"]);
                self.write_native_safely(&json!({"version": 1, "kind": "meeting_ack", "detection_id": protocol::text(&message["payload"], "detection_id"), "delivered": delivered}));
            }
        }
    }
}

// One framed request and reply on a connected socket.
fn exchange(fd: i64, request: &Value, timeout_ms: i64) -> Option<Value> {
    if unixsocket::peer_uid(fd) != Some(sys::uid()) { return None; }
    let frame = match protocol::encode_frame(request, false) { Ok(f) => f, Err(_) => return None };
    if unixsocket::write_all(fd, &frame, timeout_ms).is_err() { return None; }
    let header = match unixsocket::read_exact(fd, 4, timeout_ms) { Ok(h) => h, Err(_) => return None };
    let size = match protocol::frame_length(&header, false) { Ok(n) => n, Err(_) => return None };
    let payload = match unixsocket::read_exact(fd, size, timeout_ms) { Ok(p) => p, Err(_) => return None };
    match protocol::decode_payload(&payload) { Ok(v) => Some(v), Err(_) => None }
}

fn ultravox_socket() -> String {
    let configured = sys::env("ULTRAVOX_VOICE_SOCKET").trim().to_string();
    if !configured.is_empty() { return sys::absolute(&configured); }
    let dir = sys::env("ULTRAVOX_RUNTIME_DIR").trim().to_string();
    if !dir.is_empty() { return sys::join(&sys::absolute(&dir), "voice-v1.sock"); }
    if sys::is_macos() { return sys::join(&sys::temp_root(), "com.paretocybernetics.ultravox/voice-v1.sock"); }
    String::new()
}

fn cleanup_once() {
    let _ = crate::temp::reap_staging();
    let _ = crate::temp::reap_outputs();
}

fn accept_loop(host: Host, listener: i64) {
    let mut next: i64 = 0;
    loop {
        let fd = match unixsocket::accept(listener, -1) { Ok(f) => f, Err(_) => return };
        if unixsocket::peer_uid(fd) != Some(sys::uid()) { unixsocket::close(fd); continue; }
        next += 1;
        let id = next;
        {
            let mut s = host.state.lock().unwrap();
            if s.stop { return; }
            s.clients.insert(id, fd);
        }
        let worker = host.clone();
        let _ = std::thread::spawn(move || worker.client_loop(id, fd));
    }
}

fn ticker(host: Host, wake: mpsc::Receiver<i64>) {
    let mut cleaned: i64 = 0;
    while !host.stopped() {
        if sys::mono_ms() - cleaned >= 30000 { cleanup_once(); cleaned = sys::mono_ms(); }
        let _ = wake.recv_timeout(Duration::from_millis(host.next_wait() as u64));
        host.expire();
    }
}

fn serve(paths: &Paths, timeout_ms: i64) -> Result<(), String> {
    let token = runtime::ensure_token(paths)?;
    runtime::prepare_socket(paths)?;
    let listener = unixsocket::listen(&paths.socket)?;
    let channel = mpsc::channel::<i64>();
    let state = State { pending: HashMap::new(), clients: HashMap::new(), seen: HashMap::new(), abandoned: HashSet::new(), order: VecDeque::new(), multi_session: false, stop: false };
    let host = Host { state: Arc::new(Mutex::new(state)), native: Arc::new(Mutex::new(0)), replies: Arc::new(Mutex::new(0)),
        wake: channel.0, token: token, timeout_ms: timeout_ms, ultravox: ultravox_socket() };
    let acceptor = host.clone();
    let _ = std::thread::spawn(move || accept_loop(acceptor, listener));
    let clock = host.clone();
    let receiver = channel.1;
    let _ = std::thread::spawn(move || ticker(clock, receiver));
    host.native_loop();
    host.stop();
    sys::unlink(&paths.socket);
    let left = {
        let mut s = host.state.lock().unwrap();
        let mut left: Vec<(String, i64)> = Vec::new();
        for (id, p) in s.pending.iter() { left.push((id.clone(), p.client)); }
        s.pending.clear();
        left
    };
    for item in &left { host.refuse(item.1, &item.0, "host_stopped", "native host stopped"); }
    Ok(())
}

// One line per start/stop in <runtime>/host.log (Chrome discards stderr), trimmed to 200 lines.
fn lifecycle_log(event: &str) {
    let log = sys::join(&runtime::discover().root, "host.log");
    let mut lines: Vec<String> = Vec::new();
    if let Some(text) = sys::read_text(&log, 1048576) {
        let all: Vec<String> = text.lines().map(|l| l.to_string()).collect();
        let skip = if all.len() > 199 { all.len() - 199 } else { 0 };
        for i in skip..all.len() { lines.push(all[i].clone()); }
    }
    lines.push(format!("{} pid={} ppid={} {}", sys::stamp(), sys::pid(), sys::ppid(), event));
    let _ = sys::atomic_text(&log, &format!("{}\n", lines.join("\n")), 384);
}

pub fn run(args: &Vec<String>) -> i32 {
    let mut origin = String::new();
    let mut relay = false;
    let mut timeout: f64 = 30.0;
    let mut i: usize = 0;
    while i < args.len() {
        let a = args[i].clone();
        if a == "--operator-relay" {
            relay = true;
        } else if a == "--timeout" && i + 1 < args.len() {
            i += 1;
            timeout = match args[i].parse::<f64>() { Ok(t) => t, Err(_) => -1.0 };
        } else if a == "--parent-window" {
            i += 1;
        } else if !a.starts_with("--") && origin.is_empty() {
            origin = a;
        }
        i += 1;
    }
    let paths = runtime::discover();
    let problem = if origin != format!("chrome-extension://{}/", protocol::EXTENSION_ID) {
        "caller origin is not the installed OverSeer Browser extension".to_string()
    } else if !relay && sys::env("OVERSEER_BROWSER_ISOLATED_PROFILE") != sys::join(&paths.root, "profile") {
        "native automation is restricted to the dedicated agent Chrome instance".to_string()
    } else if !(timeout > 0.0 && timeout < 1000000.0) {
        "timeout must be finite and positive".to_string()
    } else {
        lifecycle_log("start");
        let bounded = if timeout < 0.2 { 0.2 } else if timeout > 300.0 { 300.0 } else { timeout };
        match serve(&paths, (bounded * 1000.0) as i64) {
            Ok(_) => { lifecycle_log("stopped: browser closed the native-messaging channel"); return 0; }
            Err(e) => e,
        }
    };
    lifecycle_log(&format!("refused: {}", problem));
    sys::err_line(&format!("overseer-browser native host: {}", problem));
    1
}

#[test]
fn errors_are_bounded() {
    assert_eq!(normalised(&json!({"code": "a", "message": "b", "reason": 1})).to_string(), json!({"code": "a", "message": "b"}).to_string());
    assert_eq!(protocol::text(&normalised(&Value::Null), "code"), "extension_error");
    assert_eq!(error_code("authentication failed"), "unauthorized");
    assert_eq!(error_code("invalid request_id"), "invalid_request");
}
