// Owned Chrome lifecycle: never discovers or controls existing browser windows. On macOS the
// supervisor and browser start through launchd, so they never share the caller's process coalition.
use serde_json::{json, Value};
use crate::sys;
use crate::protocol;
use crate::runtime::{self, Paths};

const DEFAULT_CHROME: &str = "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const LAUNCHER_NAME: &str = "overseer-browser-native-host";
const STATE_NAME: &str = "isolation-state.json";
const LABEL_PREFIX: &str = "com.overseer-browser.launch";
const MODE_ENV: &str = "OVERSEER_BROWSER_COALITION";
const LOG_MAX_BYTES: i64 = 1048576;
const LOG_KEEP_BYTES: i64 = 262144;
const ISOLATION_ENV: &str = "HOME PATH TMPDIR USER LOGNAME SHELL TZ LANG LANGUAGE LC_ALL LC_CTYPE LC_MESSAGES __CF_USER_TEXT_ENCODING DISPLAY WAYLAND_DISPLAY XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS XAUTHORITY OVERSEER_BROWSER_COALITION ULTRAVOX_VOICE_SOCKET ULTRAVOX_RUNTIME_DIR";

// The local browser needs none of the caller's credentials, so only listed variables pass.
pub fn isolated_env() -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for key in ISOLATION_ENV.split(" ") {
        if sys::has_env(key) { out.push((key.to_string(), sys::env(key))); }
    }
    out
}

pub fn isolated_paths(base: &Paths) -> Paths { runtime::paths_in(&sys::join(&base.root, "agent-v1")) }

pub fn connected(paths: &Paths) -> bool {
    match unixsocket::connect(&paths.socket, 100) {
        Ok(fd) => { unixsocket::close(fd); true }
        Err(_) => false,
    }
}

pub fn launchd_enabled() -> bool {
    if !sys::is_macos() { return false; }
    let mode = sys::env(MODE_ENV).trim().to_lowercase();
    if mode == "direct" || mode == "off" || mode == "0" { return false; }
    sys::is_file("/bin/launchctl")
}

pub struct Proc { pub pid: i64, pub started: i64, pub child: bool, pub code: i64, pub done: bool }

impl Proc {
    // True while the process this handle names still runs; a recycled pid does not count.
    pub fn running(&mut self) -> bool {
        if self.done { return false; }
        if self.child {
            let rc = sys::wait(self.pid, 0);
            if rc != -1000 { self.done = true; self.code = rc; }
        } else if sys::kill(self.pid, 0) != 0 {
            self.done = true;
            self.code = -1;
        } else {
            let current = sys::start_time(self.pid);
            if current >= 0 {
                if self.started < 0 { self.started = current; }
                if current != self.started { self.done = true; self.code = -1; }
            }
        }
        !self.done
    }
    pub fn signal(&mut self, number: i64) { if self.running() { sys::kill(self.pid, number); } }
    pub fn wait_for(&mut self, timeout_ms: i64) -> bool {
        let end = sys::mono_ms() + timeout_ms;
        while self.running() {
            if sys::mono_ms() >= end { return false; }
            sys::sleep_ms(50);
        }
        true
    }
}

pub fn bound_log(log: &str, max_bytes: i64, keep_bytes: i64) {
    let info = match sys::lstat(log) { Some(i) => i, None => return };
    if !info.is_file() { return; }
    let _ = sys::chmod(log, 384);
    if info.size <= max_bytes { return; }
    let mut tail = match sys::read_at(log, info.size - keep_bytes, keep_bytes) { Ok(t) => t, Err(_) => return };
    let mut newline: i64 = -1;
    for i in 0..tail.len() { if tail[i] == b'\n' { newline = i as i64; break; } }
    if newline >= 0 && newline < tail.len() as i64 - 1 {
        let mut rest: Vec<u8> = Vec::new();
        for i in (newline as usize + 1)..tail.len() { rest.push(tail[i]); }
        tail = rest;
    }
    // Rewritten in place (same inode), so a browser holding the log keeps appending to it.
    sys::overwrite(log, &tail);
}

fn launchctl(args: &Vec<String>) -> Result<sys::Ran, String> {
    let mut argv: Vec<String> = vec!["/bin/launchctl".to_string()];
    for a in args { argv.push(a.clone()); }
    sys::run(&argv, &sys::environment(), 20000)
}

fn wait_report(path: &str, timeout_ms: i64) -> Option<Value> {
    let end = sys::mono_ms() + timeout_ms;
    loop {
        if let Some(v) = sys::read_json(path, 65536) { if v.is_object() { return Some(v); } }
        if sys::mono_ms() >= end { return None; }
        sys::sleep_ms(20);
    }
}

fn prune_reports(state: &str) {
    for name in sys::list(state) {
        if name.starts_with("pid-") && name.ends_with(".json") {
            let p = sys::join(state, &name);
            if let Some(i) = sys::lstat(&p) {
                if sys::now_ms() - i.mtime_ns / 1000000 > 600000 { sys::unlink(&p); }
            }
        }
    }
}

// Submits a one-shot launchd job that detaches the command and reports its pid. Err names why launchd refused.
fn submit(argv: &Vec<String>, env: &Vec<(String, String)>, cwd: &str, log: &str, state: &str, timeout_ms: i64) -> Result<Proc, String> {
    sys::mkdirs(state)?;
    sys::chmod(state, 448)?;
    prune_reports(state);
    let token = sys::random_hex(8);
    let label = format!("{}.{}.{}", LABEL_PREFIX, sys::pid(), token);
    let spec = sys::join(state, &format!("spec-{}.json", token));
    let report = sys::join(state, &format!("pid-{}.json", token));
    let body = json!({"argv": argv, "cwd": cwd, "env": sys::env_list(env), "log": log, "pidfile": report});
    sys::write_new(&spec, &body.to_string().as_bytes().to_vec(), 384)?;
    let mut submitted = false;
    let mut keep_report = false;
    let result = submit_job(&label, &spec, &report, timeout_ms, &mut submitted, &mut keep_report);
    if submitted { let _ = launchctl(&vec!["remove".to_string(), label.clone()]); }
    sys::unlink(&spec);
    if !keep_report { sys::unlink(&report); }
    result
}

fn submit_job(label: &str, spec: &str, report: &str, timeout_ms: i64, submitted: &mut bool, keep_report: &mut bool) -> Result<Proc, String> {
    let args: Vec<String> = vec!["submit".to_string(), "-l".to_string(), label.to_string(), "-o".to_string(), "/dev/null".to_string(),
        "-e".to_string(), "/dev/null".to_string(), "--".to_string(), sys::self_path(), "__detach".to_string(), spec.to_string()];
    let done = match launchctl(&args) { Ok(d) => d, Err(e) => return Err(format!("launchctl submit could not run: {}", e)) };
    if done.code != 0 {
        return Err(format!("launchctl submit refused the job (exit {}): {}", done.code, done.out.trim()));
    }
    *submitted = true;
    let found = match wait_report(report, timeout_ms) {
        Some(v) => Some(v),
        None => {
            // Creating the report first cancels a wrapper that is merely late.
            match sys::write_new(report, &b"{\"cancelled\":true}".to_vec(), 384) {
                Ok(_) => { *keep_report = true; None }
                Err(_) => wait_report(report, 2000),
            }
        }
    };
    let value = match found {
        Some(v) => v,
        None => return Err(format!("launchd accepted the job but nothing started within {}s; the start was cancelled", timeout_ms / 1000)),
    };
    if protocol::has(&value, "error") {
        return Err(format!("launchd started the wrapper but the command did not start: {}", protocol::text(&value, "error")));
    }
    let pid = match protocol::int(&value, "pid") { Some(p) => p, None => return Err("launchd reported no process id".to_string()) };
    Ok(Proc { pid: pid, started: sys::start_time(pid), child: false, code: 0, done: false })
}

// The command inside the launchd job: launchd jobs inherit nothing, so everything comes from the spec.
pub fn detach(spec: &str) {
    let value = match sys::read_json(spec, 1048576) { Some(v) => v, None => return };
    sys::unlink(spec);
    let mut argv: Vec<String> = Vec::new();
    if let Some(a) = value["argv"].as_array() { for x in a { if let Some(s) = x.as_str() { argv.push(s.to_string()); } } }
    let mut env: Vec<String> = Vec::new();
    if let Some(a) = value["env"].as_array() { for x in a { if let Some(s) = x.as_str() { env.push(s.to_string()); } } }
    if argv.is_empty() { return; }
    let mut path = String::new();
    for e in &env { if e.starts_with("PATH=") { path = e[5..].to_string(); } }
    if let Some(found) = sys::which(&argv[0], &path) { argv[0] = found; }
    sys::exec_detached(&argv, &env, &protocol::text(&value, "cwd"), &protocol::text(&value, "log"), &protocol::text(&value, "pidfile"));
}

// Starts argv detached, in a fresh launchd coalition on macOS, else directly with one warning.
pub fn spawn(argv: &Vec<String>, env: &Vec<(String, String)>, log: &str, state: &str, what: &str, timeout_ms: i64) -> Result<Proc, String> {
    bound_log(log, LOG_MAX_BYTES, LOG_KEEP_BYTES);
    if launchd_enabled() {
        match submit(argv, env, &sys::cwd(), log, state, timeout_ms) {
            Ok(p) => return Ok(p),
            Err(e) => sys::err_line(&format!("overseer-browser: warning: launchd refused ({}); starting {} directly, so it shares the caller's process coalition", e, what)),
        }
    }
    let mut command = argv.clone();
    let mut path = String::new();
    for p in env { if p.0 == "PATH" { path = p.1.clone(); } }
    match sys::which(&command[0], &path) { Some(f) => command[0] = f, None => return Err(format!("executable not found: {}", command[0])) }
    if !sys::is_file(&command[0]) { return Err(format!("executable not found: {}", command[0])); }
    let pid = sys::spawn(&command, env, "", log)?;
    Ok(Proc { pid: pid, started: -1, child: true, code: 0, done: false })
}

fn built(root: &str) -> Option<String> {
    for candidate in ["extension", "extension/.output/chrome-mv3", "chrome-extension"] {
        let p = sys::join(root, candidate);
        if sys::is_file(&sys::join(&p, "manifest.json")) { return Some(p); }
    }
    None
}

// The extension that belongs to the installed runtime this binary is in (<root>/bin/overseer-browser).
pub fn default_extension() -> Result<String, String> {
    let install = sys::parent(&sys::parent(&sys::self_path()));
    let mut roots: Vec<String> = vec![install.clone(), sys::parent(&install)];
    if let Some(source) = sys::read_text(&sys::join(&install, "source-root"), 4096) { roots.push(source.trim().to_string()); }
    for root in &roots { if let Some(found) = built(root) { return Ok(found); } }
    Err("No built extension found; run the platform installer".to_string())
}

fn launch_targets() -> Result<(String, String), String> {
    let chrome = sys::env_or("OVERSEER_BROWSER_CHROME", DEFAULT_CHROME);
    let over = sys::env("OVERSEER_BROWSER_EXTENSION");
    let extension = sys::resolve(&if over.is_empty() { default_extension()? } else { over });
    if !sys::is_file(&chrome) {
        return Err(format!("Chrome for Testing is missing at {}; set OVERSEER_BROWSER_CHROME to the Chrome for Testing binary", chrome));
    }
    if !sys::is_file(&sys::join(&extension, "manifest.json")) {
        return Err(format!("the built extension is missing from {} (no manifest.json there); set OVERSEER_BROWSER_EXTENSION to a built chrome-mv3 directory", extension));
    }
    Ok((chrome, extension))
}

fn socket_path_problem(paths: &Paths) -> Option<String> {
    if paths.socket.len() <= 103 { return None; }
    Some(format!("the isolated runtime path is too long for a Unix socket ({} > 103 bytes), so the native host cannot bind {}; use a shorter OVERSEER_BROWSER_RUNTIME than {}",
        paths.socket.len(), paths.socket, paths.root))
}

pub fn supervisor_alive(running: &str) -> bool {
    match sys::read_json(running, 65536) {
        Some(v) => match protocol::int(&v, "pid") { Some(p) => sys::pid_exists(p), None => false },
        None => false,
    }
}

fn running_path(paths: &Paths) -> String { sys::join(&paths.root, "supervisor.running") }

fn start_supervisor(paths: &Paths, chrome: &str, extension: &str, mode: &str) -> Result<(), String> {
    sys::unlink(&sys::join(&paths.root, "quit"));
    let argv: Vec<String> = vec![sys::self_path(), "__supervise".to_string(), paths.root.clone(), chrome.to_string(), extension.to_string(), mode.to_string()];
    let _ = spawn(&argv, &isolated_env(), &sys::join(&paths.root, "chrome.log"), &sys::join(&paths.root, "launch"), "the isolated supervisor", 15000)?;
    Ok(())
}

fn wait_for_connection(paths: &Paths, timeout_ms: i64) -> bool {
    let end = sys::mono_ms() + timeout_ms;
    while sys::mono_ms() < end {
        if connected(paths) { return true; }
        sys::sleep_ms(100);
    }
    connected(paths)
}

pub fn stop_instance(paths: &Paths, timeout_ms: i64) -> Result<(), String> {
    let quit = sys::join(&paths.root, "quit");
    let _ = sys::write_new(&quit, &Vec::new(), 384);
    let end = sys::mono_ms() + timeout_ms;
    while sys::exists(&running_path(paths)) {
        if sys::mono_ms() >= end { return Err("Dedicated Chrome shutdown timed out; no other browser was signalled".to_string()); }
        sys::sleep_ms(100);
    }
    Ok(())
}

// Starts (or repairs once) the isolated instance and waits for its native port.
pub fn ensure_instance(paths: &Paths, timeout_ms: i64) -> Result<(), String> {
    runtime::ensure_token(paths)?;
    if connected(paths) { return Ok(()); }
    if let Some(problem) = socket_path_problem(paths) { return Err(problem); }
    let targets = launch_targets()?;
    let chrome = targets.0;
    let extension = targets.1;
    let running = running_path(paths);
    if sys::exists(&running) && !supervisor_alive(&running) { sys::unlink(&running); }
    if !sys::exists(&running) { start_supervisor(paths, &chrome, &extension, "load-extension")?; }
    if wait_for_connection(paths, timeout_ms) { return Ok(()); }
    let cause = diagnose(paths, &extension);
    let patience = if timeout_ms < 5000 { 5000 } else if timeout_ms > 20000 { 20000 } else { timeout_ms };
    if let Err(e) = stop_instance(paths, patience) { return Err(format!("{} Replacing that instance failed: {}", cause, e)); }
    start_supervisor(paths, &chrome, &extension, "exclusive")?;
    if wait_for_connection(paths, if timeout_ms < 20000 { timeout_ms } else { 20000 }) { return Ok(()); }
    let cause = diagnose(paths, &extension);
    let _ = stop_instance(paths, patience);
    Err(format!("{} (retried once with the exclusive extension load path; that instance was closed)", cause))
}

fn extension_version(extension: &str) -> Value {
    match sys::read_json(&sys::join(extension, "manifest.json"), 1048576) {
        Some(v) => match v.get("version") { Some(x) => json!(protocol::text(&v, "version")), None => Value::Null },
        None => Value::Null,
    }
}

fn chrome_version(chrome: &str, state: &str) -> Value {
    if sys::mkdirs(state).is_err() { return Value::Null; }
    let log = sys::join(state, &format!("out-{}.log", sys::random_hex(8)));
    let argv: Vec<String> = vec![chrome.to_string(), "--version".to_string()];
    let mut text = String::new();
    if let Ok(mut p) = spawn(&argv, &isolated_env(), &log, state, "Chrome", 10000) {
        if !p.wait_for(10000) { p.signal(9); }
        text = match sys::read_text(&log, 65536) { Some(t) => t.trim().to_string(), None => String::new() };
    }
    sys::unlink(&log);
    if text.is_empty() { Value::Null } else { json!(text) }
}

fn shell_quote(value: &str) -> String { format!("'{}'", value.replace("'", "'\\''")) }

// The launcher the profile's manifest names: Chrome needs an absolute executable of this runtime.
fn write_host_launcher(root: &str) -> Result<String, String> {
    let launcher = sys::join(root, LAUNCHER_NAME);
    let body = format!("#!/bin/sh\n# OverSeer Browser isolated native host launcher, generated by the isolated supervisor.\nexec {} host \"$@\"\n", shell_quote(&sys::self_path()));
    sys::atomic_text(&launcher, &body, 448)?;
    Ok(launcher)
}

fn write_state(root: &str, payload: &Value) {
    let _ = sys::atomic_text(&sys::join(root, STATE_NAME), &serde_json::to_string_pretty(payload).unwrap(), 384);
}

pub fn read_state(root: &str) -> Value {
    match sys::read_json(&sys::join(root, STATE_NAME), 1048576) {
        Some(v) => if v.is_object() { v } else { json!({}) },
        None => json!({}),
    }
}

fn has_state(state: &Value) -> bool { match state.as_object() { Some(m) => !m.is_empty(), None => false } }
fn started_at(state: &Value) -> f64 { match state.get("started_at") { Some(v) => match v.as_f64() { Some(f) => f, None => 0.0 }, None => 0.0 } }

fn tail_lines(path: &str, count: usize) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let info = match sys::stat(path) { Some(i) => i, None => return out };
    let start = if info.size > 262144 { info.size - 262144 } else { 0 };
    let data = match sys::read_at(path, start, info.size - start) { Ok(d) => d, Err(_) => return out };
    let text = String::from_utf8_lossy(&data).to_string();
    let lines: Vec<String> = text.lines().map(|l| l.to_string()).collect();
    let skip = if lines.len() > count { lines.len() - count } else { 0 };
    for i in skip..lines.len() { out.push(lines[i].clone()); }
    out
}

fn host_lines_since(log: &str, started: f64) -> Vec<String> {
    let mut recent: Vec<String> = Vec::new();
    for line in tail_lines(log, 50) {
        let stamp = match line.find(" ") { Some(i) => line[..i].to_string(), None => line.clone() };
        let when = sys::parse_stamp(&stamp);
        if when >= 0 && when as f64 >= started - 2.0 { recent.push(line); }
    }
    recent
}

// The folder Chrome registered the extension from, or "".
fn registration(profile: &str) -> String {
    for name in ["Default/Secure Preferences", "Default/Preferences", "Secure Preferences"] {
        if let Some(v) = sys::read_json(&sys::join(profile, name), 16777216) {
            let path = protocol::text(&v["extensions"]["settings"][protocol::EXTENSION_ID], "path");
            if !path.is_empty() { return path; }
        }
    }
    String::new()
}

fn last_error(log: &str) -> String {
    let lines = tail_lines(log, 200);
    let mut i = lines.len();
    while i > 0 {
        i -= 1;
        if lines[i].contains("ERROR") { return lines[i].chars().take(300).collect::<String>(); }
    }
    String::new()
}

fn executable(path: &str) -> bool { match sys::stat(path) { Some(i) => i.is_file() && i.mode % 128 >= 64, None => false } }

fn or_path(state: &Value, key: &str, fallback: &str) -> String { let t = protocol::text(state, key); if t.is_empty() { fallback.to_string() } else { t } }

// Why the instance never connected, from the launch record, the host log and Chrome's registration.
pub fn diagnose(paths: &Paths, extension: &str) -> String {
    let root = paths.root.clone();
    let chrome_log = sys::join(&root, "chrome.log");
    let host_log = sys::join(&root, "host.log");
    let state = read_state(&root);
    if !has_state(&state) {
        return format!("the isolated supervisor wrote no launch record in {}, so no isolated Chrome was started there; run the command again. Chrome log: {}", root, chrome_log);
    }
    let mode = or_path(&state, "load_mode", "load-extension");
    let host_lines = host_lines_since(&host_log, started_at(&state));
    if !sys::exists(&running_path(paths)) {
        let detail = last_error(&chrome_log);
        let extra = if detail.is_empty() { String::new() } else { format!(". Last Chrome error: {}", detail) };
        let code = match state.get("exit_code") { Some(c) => c.to_string(), None => "unknown".to_string() };
        return format!("isolated Chrome exited before the extension connected (exit code {}){}. Chrome log: {}", code, extra, chrome_log);
    }
    if host_lines.is_empty() {
        let launcher = or_path(&state, "native_host", &sys::join(&root, LAUNCHER_NAME));
        if !executable(&launcher) {
            return format!("the extension could not start its native host: the isolated profile manifest names {}, which is missing or not executable, so the extension loads and its port never opens. Chrome log: {}", launcher, chrome_log);
        }
        let registered = registration(&or_path(&state, "profile", &sys::join(&root, "profile")));
        if registered.is_empty() {
            return format!("Chrome did not register the extension from {} (load mode {}), so it never opened its native-messaging port. Chrome log: {}", extension, mode, chrome_log);
        }
        return format!("Chrome registered the extension from {} but it never opened its native-messaging port, so the connection is blocked in this profile rather than unloaded. Native host log: {}", registered, host_log);
    }
    for line in &host_lines {
        if line.contains("socket path exceeds") {
            return format!("the native host cannot bind {} because the runtime path is too long for a Unix socket; use a shorter OVERSEER_BROWSER_RUNTIME than {}. Native host log: {}", paths.socket, root, host_log);
        }
    }
    format!("the native host started ({}) but did not answer on {}. Native host log: {}", host_lines[host_lines.len() - 1].trim(), paths.socket, host_log)
}

// Whether the live isolated browser shares a launchd coalition with this process (macOS only).
pub fn coalition_report(state: &Value, running: bool) -> Value {
    let pid = match protocol::int(state, "chrome_pid") { Some(p) => p, None => 0 };
    if !sys::is_macos() || !running || pid <= 0 { return json!({"ok": true, "shared_with_caller": null}); }
    let browser = sys::coalition(pid);
    let caller = sys::coalition(sys::pid());
    if browser < 0 || caller < 0 { return json!({"ok": true, "shared_with_caller": null, "note": "coalition ids unavailable"}); }
    let shared = browser == caller;
    let mut report = json!({"ok": !shared, "shared_with_caller": shared, "browser_pid": pid});
    if shared {
        protocol::put(&mut report, "hint", json!("the isolated browser runs in the same process coalition as this shell, so quitting an app registered there would also stop it; see \"launchd refused\" in agent-v1/chrome.log, then restart the session"));
    }
    report
}

pub fn health(paths: &Paths) -> Value {
    let root = paths.root.clone();
    let state = read_state(&root);
    let launcher = or_path(&state, "native_host", &sys::join(&root, LAUNCHER_NAME));
    let extension = protocol::text(&state, "extension");
    let registered = registration(&sys::join(&root, "profile"));
    let launched = has_state(&state);
    let port = !host_lines_since(&sys::join(&root, "host.log"), started_at(&state)).is_empty();
    let running = supervisor_alive(&running_path(paths));
    // Chrome writes its preferences late, so an open native port is the proof of a loaded extension.
    let matches_folder = !registered.is_empty() && !extension.is_empty() && sys::resolve(&registered) == sys::resolve(&extension);
    let launcher_ok = executable(&launcher);
    let extension_ok = port || !launched || matches_folder;
    let coalition = coalition_report(&state, running);
    let ok = launcher_ok && extension_ok && coalition["ok"].as_bool() == Some(true) && (port || !running);
    let mode = match state.get("load_mode") { Some(v) => v.clone(), None => Value::Null };
    let version = match state.get("extension_version") { Some(v) => v.clone(), None => Value::Null };
    let path = if extension.is_empty() { Value::Null } else { json!(extension) };
    let registered_value = if registered.is_empty() { Value::Null } else { json!(registered) };
    json!({
        "load_mode": mode,
        "native_host_launcher": {"path": launcher, "ok": launcher_ok},
        "extension": {"path": path, "version": version, "registered_path": registered_value, "ok": extension_ok},
        "native_port": {"ok": port, "running": running},
        "coalition": coalition,
        "ok": ok
    })
}

// Chrome keeps running a cached MV3 service worker after the folder changes, so drop it on a version change.
pub fn reset_stale_worker(profile: &str, extension: &str) -> bool {
    let version = extension_version(extension);
    let version = match version.as_str() { Some(s) => s.to_string(), None => return false };
    let marker = sys::join(profile, "overseer-extension-version");
    let previous = match sys::read_text(&marker, 256) { Some(t) => t.trim().to_string(), None => String::new() };
    if previous == version { return false; }
    let cache = sys::join(profile, "Default/Service Worker");
    let reset = sys::exists(&cache);
    if reset {
        sys::remove_tree(&cache);
        let was = if previous.is_empty() { "unknown".to_string() } else { previous };
        sys::err_line(&format!("overseer-browser: extension {} -> {}; cleared cached service worker in {}", was, version, cache));
    }
    let _ = sys::atomic_text(&marker, &version, 384);
    reset
}

pub fn supervise(root: &str, chrome: &str, extension: &str, mode: &str) -> Result<(), String> {
    runtime::ensure_private_directory(root)?;
    let profile = sys::join(root, "profile");
    runtime::ensure_private_directory(&profile)?;
    // Chromium resolves per-user native manifests relative to --user-data-dir.
    let host = write_host_launcher(root)?;
    runtime::write_manifest(&sys::join(&profile, &format!("NativeMessagingHosts/{}.json", protocol::NATIVE_HOST_NAME)), &host)?;
    reset_stale_worker(&profile, extension);
    let running = sys::join(root, "supervisor.running");
    // Exclusive creation also protects concurrent or abandoned startup attempts.
    sys::write_new(&running, &json!({"pid": sys::pid(), "profile": profile}).to_string().as_bytes().to_vec(), 384)?;
    let mut flags: Vec<String> = vec![format!("--load-extension={}", extension)];
    if mode == "exclusive" || mode == "disable-extensions-except" { flags.insert(0, format!("--disable-extensions-except={}", extension)); }
    let mut record = json!({
        "version": 1, "started_at": sys::now_s(), "chrome": chrome,
        "chrome_version": chrome_version(chrome, &sys::join(root, "launch")),
        "extension": extension, "extension_version": extension_version(extension),
        "native_host": host, "load_mode": mode, "flags": flags, "profile": profile
    });
    let mut env = sys::with_env(&isolated_env(), "OVERSEER_BROWSER_RUNTIME", root);
    env = sys::with_env(&env, "OVERSEER_BROWSER_ISOLATED_PROFILE", &profile);
    let mut argv: Vec<String> = vec![chrome.to_string(), format!("--user-data-dir={}", profile)];
    for f in &flags { argv.push(f.clone()); }
    for f in ["--no-first-run", "--no-default-browser-check", "--disable-background-mode", "about:blank"] { argv.push(f.to_string()); }
    let quit = sys::join(root, "quit");
    let started = spawn(&argv, &env, &sys::join(root, "chrome.log"), &sys::join(root, "launch"), "the isolated Chrome", 15000);
    let mut result: Result<(), String> = Ok(());
    let mut chrome_pid = Value::Null;
    let mut exit_code = Value::Null;
    match started {
        Ok(mut p) => {
            chrome_pid = json!(p.pid);
            let _ = sys::atomic_text(&running, &json!({"pid": p.pid, "profile": profile}).to_string(), 384);
            protocol::put(&mut record, "chrome_pid", json!(p.pid));
            write_state(root, &record);
            while p.running() && !sys::exists(&quit) { sys::sleep_ms(100); }
            if p.running() {
                p.signal(15);
                if !p.wait_for(10000) { p.signal(9); p.wait_for(5000); }
            }
            if !p.running() { exit_code = json!(p.code); }
        }
        Err(e) => { sys::err_line(&format!("overseer-browser: {}", e)); result = Err(e); }
    }
    protocol::put(&mut record, "chrome_pid", chrome_pid);
    protocol::put(&mut record, "ended_at", json!(sys::now_s()));
    protocol::put(&mut record, "exit_code", exit_code);
    protocol::put(&mut record, "quit_requested", json!(sys::exists(&quit)));
    write_state(root, &record);
    sys::unlink(&running);
    sys::unlink(&quit);
    result
}

#[test]
fn environment_is_allowlisted() {
    std::env::set_var("OB_SECRET_TOKEN", "x");
    for p in isolated_env() { assert!(p.0 != "OB_SECRET_TOKEN"); }
}

#[test]
fn log_is_bounded_and_keeps_the_tail() {
    let path = sys::join(&sys::temp_root(), &format!("ob-log-{}", sys::random_hex(6)));
    let mut text = String::new();
    for i in 0..200 { text.push_str(&format!("line {}\n", i)); }
    std::fs::write(&path, &text).unwrap();
    bound_log(&path, 100, 40);
    let kept = sys::read_text(&path, 1000).unwrap();
    assert!(kept.len() <= 40 && kept.ends_with("line 199\n") && kept.starts_with("line "));
    assert_eq!(sys::lstat(&path).unwrap().mode, 384);
    sys::unlink(&path);
}

#[test]
fn stale_worker_is_cleared_on_upgrade() {
    let root = sys::join(&sys::temp_root(), &format!("ob-sw-{}", sys::random_hex(6)));
    let ext = sys::join(&root, "ext");
    sys::mkdirs(&sys::join(&root, "p/Default/Service Worker")).unwrap();
    sys::mkdirs(&ext).unwrap();
    std::fs::write(&sys::join(&ext, "manifest.json"), "{\"version\":\"2\"}").unwrap();
    assert!(reset_stale_worker(&sys::join(&root, "p"), &ext));
    assert!(!sys::exists(&sys::join(&root, "p/Default/Service Worker")));
    assert!(!reset_stale_worker(&sys::join(&root, "p"), &ext));
    sys::remove_tree(&root);
}
