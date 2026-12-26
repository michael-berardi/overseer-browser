// Release checks, update notices and verified self-update (update contract v1). The only network use
// is one anonymous GET of the public "latest release" record, at most once a day, by a detached child.
use serde_json::{json, Value};
use std::http;
use crate::sys;
use crate::protocol;

const TOOL: &str = "overseer-browser";
// scripts/build-release.sh replaces this neutral placeholder with the release repository.
const RELEASE_REPO: &str = "example-user/overseer-browser";
const USER_AGENT: &str = "overseer-browser-update-check";
const INTERVAL: f64 = 86400.0;
const KEEP_PREVIOUS_MS: i64 = 604800000;
const INSTALL_STALE: f64 = 3600.0;
const LOG_LIMIT: i64 = 262144;
const NOTES_LIMIT: usize = 600;
const STATE_FILE: &str = "update-check.json";
const LOG_FILE: &str = "auto-update.log";

const NO_CHECK_ENV: &str = "OVERSEER_BROWSER_NO_UPDATE_CHECK";
const AGENT_ENV: &str = "OVERSEER_BROWSER_AGENT";
const API_ENV: &str = "OVERSEER_BROWSER_UPDATE_API";
const REPO_ENV: &str = "OVERSEER_BROWSER_RELEASE_REPO";
const BASE_ENV: &str = "OVERSEER_BROWSER_RELEASE_BASE";
const CACHE_ENV: &str = "OVERSEER_BROWSER_CACHE_DIR";
const HOME_ENV: &str = "OVERSEER_BROWSER_HOME";
const BIN_ENV: &str = "OVERSEER_BROWSER_BIN_DIR";

pub struct UpdateError { pub code: String, pub message: String }
fn oops(code: &str, message: &str) -> UpdateError { UpdateError { code: code.to_string(), message: message.to_string() } }

// Stable x.y.z (optionally v-prefixed) only; anything else is never newer.
pub fn parse_version(value: &str) -> Option<(i64, i64, i64)> {
    let v = if value.starts_with("v") { value[1..].to_string() } else { value.to_string() };
    let mut n: Vec<i64> = Vec::new();
    for part in v.split(".") {
        if part.is_empty() || part.len() > 9 { return None; }
        for c in part.chars() { if !c.is_ascii_digit() { return None; } }
        n.push(part.parse::<i64>().unwrap_or(0));
    }
    if n.len() != 3 { return None; }
    Some((n[0], n[1], n[2]))
}
pub fn is_newer(candidate: &str, current: &str) -> bool {
    match (parse_version(candidate), parse_version(current)) { (Some(a), Some(b)) => a > b, _ => false }
}

fn on(value: &str) -> bool { let v = value.trim().to_lowercase(); v == "1" || v == "true" || v == "yes" || v == "on" }

pub fn cache_dir() -> String {
    let over = sys::env(CACHE_ENV);
    if !over.is_empty() { return sys::absolute(&over); }
    if sys::is_macos() { return sys::join(&sys::home(), &format!("Library/Caches/{}", TOOL)); }
    sys::join(&sys::env_or("XDG_CACHE_HOME", &sys::join(&sys::home(), ".cache")), TOOL)
}

pub fn tool_home() -> String {
    let over = sys::env(HOME_ENV);
    if !over.is_empty() { return sys::absolute(&over); }
    sys::join(&sys::home(), ".overseer-browser")
}

#[derive(Clone)]
pub struct State {
    pub checked_at: f64, pub latest: String, pub notes: String, pub error: String, pub skip: String,
    pub auto: bool, pub asked: bool, pub checks: bool, pub shown: String, pub shown_at: f64,
    pub installing: String, pub installing_at: f64, pub auto_error: String,
}

fn num(v: &Value, key: &str) -> f64 { match v.get(key) { Some(x) => match x.as_f64() { Some(f) => f, None => 0.0 }, None => 0.0 } }
fn bit(v: &Value, key: &str, fallback: bool) -> bool { match protocol::flag(v, key) { Some(b) => b, None => fallback } }

pub fn load_state() -> State {
    let v = match sys::read_json(&sys::join(&cache_dir(), STATE_FILE), 65536) { Some(v) => v, None => json!({}) };
    State { checked_at: num(&v, "checked_at"), latest: protocol::text(&v, "latest"), notes: protocol::text(&v, "notes"), error: protocol::text(&v, "error"),
        skip: protocol::text(&v, "skip"), auto: bit(&v, "auto", false), asked: bit(&v, "asked", false), checks: bit(&v, "checks", true),
        shown: protocol::text(&v, "shown"), shown_at: num(&v, "shown_at"), installing: protocol::text(&v, "installing"),
        installing_at: num(&v, "installing_at"), auto_error: protocol::text(&v, "auto_error") }
}

fn cut(text: &str, limit: usize) -> String { text.chars().take(limit).collect::<String>() }

// Atomic 0600 write of the single state file.
pub fn save_state(s: &State) -> Result<(), String> {
    let directory = cache_dir();
    sys::mkdirs(&directory)?;
    let v = json!({"checked_at": s.checked_at, "latest": s.latest, "notes": cut(&s.notes, NOTES_LIMIT), "error": cut(&s.error, 300), "skip": s.skip,
        "auto": s.auto, "asked": s.asked, "checks": s.checks, "shown": s.shown, "shown_at": s.shown_at, "installing": s.installing,
        "installing_at": s.installing_at, "auto_error": cut(&s.auto_error, 300)});
    sys::atomic_text(&sys::join(&directory, STATE_FILE), &v.to_string(), 384)
}

pub fn remove_state() {
    let folder = cache_dir();
    for name in [STATE_FILE, LOG_FILE] { sys::unlink(&sys::join(&folder, name)); }
    sys::rmdir(&folder);
    sys::remove_tree(&sys::join(&tool_home(), "previous"));
}

fn repo() -> String {
    let r = sys::env_or(REPO_ENV, RELEASE_REPO);
    let parts: Vec<String> = r.split("/").map(|s| s.to_string()).collect();
    if parts.len() != 2 || !protocol::charset(&parts[0], "._-", 100) || !protocol::charset(&parts[1], "._-", 100) || parts[0] == "example-user" { return String::new(); }
    r
}

fn one_line(text: &str) -> String {
    let words: Vec<String> = text.split_whitespace().map(|s| s.to_string()).collect();
    cut(&words.join(" "), 300)
}

// One anonymous GET (or a file:// read): fixed User-Agent, no cookies, identifiers or query string.
fn get(url: &str, limit: i64, accept: &str, save_to: &str) -> Result<String, String> {
    let name = sys::base(url);
    if url.starts_with("file://") {
        let data = sys::read_bytes(&url[7..].to_string(), limit)?;
        if !save_to.is_empty() { sys::write_new(save_to, &data, 384)?; return Ok(String::new()); }
        return match sys::text_of(&data) { Some(t) => Ok(t), None => Err(format!("{} is not text", name)) };
    }
    let headers = json!({"Accept": accept}).to_string();
    let mut options = json!({"timeout_ms": 4000, "redirects": 5, "max_bytes": limit, "user_agent": USER_AGENT});
    if !save_to.is_empty() {
        protocol::put(&mut options, "save_to", json!(save_to));
        protocol::put(&mut options, "timeout_ms", json!(120000));
    }
    let response = http::send("GET", url, &headers, "", &options.to_string());
    if response.error_kind == "timeout" { return Err("no answer within the time limit".to_string()); }
    if response.error_kind == "too_large" { return Err(format!("{} is larger than expected", name)); }
    if !response.ok { return Err(format!("network error: {}", response.error)); }
    if response.status < 200 || response.status >= 300 { return Err(format!("HTTP {} from the release server", response.status)); }
    Ok(response.body)
}

// Fetches the latest release record once and records the outcome, or its cause.
pub fn check_now(current: &str) -> Result<State, String> {
    let mut latest = String::new();
    let mut notes = String::new();
    let mut error = String::new();
    let r = repo();
    let mut url = sys::env(API_ENV);
    if url.is_empty() && !r.is_empty() { url = format!("https://api.github.com/repos/{}/releases/latest", r); }
    if url.is_empty() {
        error = format!("this build names no release repository; set {}=owner/repo", REPO_ENV);
    } else {
        match get(&url, 1048576, "application/vnd.github+json", "") {
            Ok(body) => match serde_json::from_str::<Value>(&body) {
                Ok(record) => {
                    if !record.is_object() {
                        error = "the release record is not a JSON object".to_string();
                    } else if protocol::flag(&record, "draft") != Some(true) && protocol::flag(&record, "prerelease") != Some(true) {
                        if let Some(v) = parse_version(&protocol::text(&record, "tag_name")) {
                            latest = format!("{}.{}.{}", v.0, v.1, v.2);
                            notes = cut(&protocol::text(&record, "body"), NOTES_LIMIT);
                        }
                    }
                }
                Err(e) => error = one_line(&format!("{}", e)),
            },
            Err(e) => error = one_line(&e),
        }
    }
    let mut state = load_state();
    state.checked_at = sys::now_s();
    state.latest = latest;
    state.notes = notes;
    state.error = error;
    save_state(&state)?;
    Ok(state)
}

pub fn due(state: &State) -> bool {
    let elapsed = sys::now_s() - state.checked_at;
    state.checked_at == 0.0 || !(elapsed >= 0.0 && elapsed < INTERVAL)
}

pub fn automatic_checks() -> bool { !on(&sys::env(NO_CHECK_ENV)) && load_state().checks }

// Automatic checks and notices run only for a person at a terminal.
pub fn notices_allowed(json_output: bool) -> bool {
    if json_output || !sys::env("CI").is_empty() || on(&sys::env(AGENT_ENV)) { return false; }
    if !sys::isatty(1) || !sys::isatty(2) { return false; }
    automatic_checks()
}

// A detached copy of this program; the parent never waits for it.
fn spawn_background(args: &Vec<String>) {
    let mut argv: Vec<String> = vec![sys::self_path(), "__background".to_string()];
    for a in args { argv.push(a.clone()); }
    let _ = sys::spawn(&argv, &sys::environment(), "", "");
}

pub fn start_background_check(current: &str, force: bool) -> bool {
    let mut state = load_state();
    if !force && !due(&state) { return false; }
    // Claims the slot first, so parallel commands do not start another.
    state.checked_at = sys::now_s();
    if save_state(&state).is_err() { return false; }
    spawn_background(&vec![current.to_string()]);
    true
}

// "release" for the one-step installer's layout, else "source".
pub fn install_kind(current: &str) -> String {
    if installed_version(&tool_home(), current) == current { "release".to_string() } else { "source".to_string() }
}

pub fn update_command(current: &str) -> String {
    if install_kind(current) == "source" { format!("git pull --ff-only && {} update", TOOL) } else { format!("{} update", TOOL) }
}

// The one- or two-line notice, at most once a day per version.
pub fn notice(current: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut state = load_state();
    let latest = state.latest.clone();
    let now = sys::now_s();
    if !is_newer(&latest, current) || state.skip == latest { return out; }
    if state.installing == latest && now - state.installing_at < INSTALL_STALE { return out; }
    let since = now - state.shown_at;
    if state.shown == latest && since >= 0.0 && since < INTERVAL { return out; }
    state.shown = latest.clone();
    state.shown_at = now;
    if save_state(&state).is_err() { return out; }
    out.push(format!("{} {} available (you have {}) · run: {}", TOOL, latest, current, update_command(current)));
    if state.auto && !state.auto_error.is_empty() {
        out.push(format!("automatic update failed: {} update --auto status · skip: {} update --skip", TOOL, TOOL));
    } else if state.auto {
        out.push(format!("skip: {} update --skip", TOOL));
    } else {
        out.push(format!("turn on automatic updates: {} update --auto on · skip: {} update --skip", TOOL, TOOL));
    }
    out
}

pub fn emit_notice(lines: &Vec<String>) {
    let dim = sys::env("NO_COLOR").is_empty() && sys::isatty(2);
    for i in 0..lines.len() {
        if dim && i > 0 { sys::err_line(&format!("\x1b[2m{}\x1b[0m", lines[i])); } else { sys::err_line(&lines[i]); }
    }
}

pub fn release_notes(notes: &str, lines: usize, limit: usize) -> String {
    let mut kept: Vec<String> = Vec::new();
    for line in notes.lines() {
        let t = line.trim().to_string();
        if !t.is_empty() && kept.len() < lines { kept.push(t); }
    }
    cut(&kept.join("\n"), limit)
}

pub fn report(current: &str, state: &State) -> Value {
    let available = is_newer(&state.latest, current);
    let kind = if !state.error.is_empty() { "failed" } else if available { "available" } else { "current" };
    let latest = if state.latest.is_empty() { Value::Null } else { json!(state.latest) };
    let command = if available { update_command(current) } else { String::new() };
    let notes = if available { release_notes(&state.notes, 6, 500) } else { String::new() };
    json!({"state": kind, "current": current, "latest": latest, "error": state.error, "skipped": available && state.skip == state.latest,
           "auto": state.auto, "command": command, "notes": notes})
}

pub fn parse_sums(text: &str, name: &str) -> String {
    for line in text.lines() {
        let parts: Vec<String> = line.split_whitespace().map(|s| s.to_string()).collect();
        if parts.len() != 2 { continue; }
        let digest = parts[0].to_lowercase();
        let file = if parts[1].starts_with("*") { parts[1][1..].to_string() } else { parts[1].clone() };
        if protocol::hex64(&digest) && file == name { return digest; }
    }
    String::new()
}

fn installed_version(home: &str, version: &str) -> String {
    match sys::read_text(&sys::join(home, &format!("releases/release-{}/VERSION", version)), 64) {
        Some(t) => t.trim().to_string(),
        None => String::new(),
    }
}

// Runs a child with its output appended to `log` ("" keeps it on stderr).
fn run_visible(argv: &Vec<String>, env: &Vec<(String, String)>, log: &str) -> i64 {
    match sys::run(argv, env, 900000) {
        Ok(r) => {
            if log.is_empty() { sys::write_fd(2, &r.out.as_bytes().to_vec()); } else { append(log, &r.out); }
            r.code
        }
        Err(e) => { say(log, &format!("{} update: {}", TOOL, e)); 127 }
    }
}

fn append(path: &str, text: &str) { let _ = std::fs::append_str(path, text); }
fn say(log: &str, line: &str) { if log.is_empty() { sys::err_line(line); } else { append(log, &format!("{}\n", line)); } }

fn installer_env(extra: &Vec<(String, String)>) -> Vec<(String, String)> {
    let mut env = sys::environment();
    for p in extra { env = sys::with_env(&env, &p.0, &p.1); }
    let saved = sys::join(&sys::home(), "Library/Application Support/OverSeer/browser/cli-launcher-path");
    let mut has_bin = false;
    for p in &env { if p.0 == BIN_ENV { has_bin = true; } }
    if sys::is_macos() && !has_bin {
        if let Some(launcher) = sys::read_text(&saved, 4096) {
            let launcher = launcher.trim().to_string();
            if !launcher.is_empty() { env = sys::with_env(&env, BIN_ENV, &sys::parent(&launcher)); }
        }
    }
    env
}

fn releases(folder: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for name in sys::list(folder) { if name.starts_with("release-") { out.push(name); } }
    out
}

fn keep_previous(current: &str) -> bool {
    let home = tool_home();
    let release = sys::join(&home, &format!("releases/release-{}", current));
    if !sys::is_dir(&release) { return false; }
    let previous = sys::join(&home, "previous");
    sys::remove_tree(&previous);
    if sys::mkdirs(&previous).is_err() { return false; }
    sys::rename(&release, &sys::join(&previous, &sys::base(&release))).is_ok()
}

fn copy_tree(source: &str, destination: &str) -> bool {
    let argv: Vec<String> = vec!["/bin/cp".to_string(), "-R".to_string(), source.to_string(), destination.to_string()];
    match sys::run(&argv, &sys::environment(), 120000) { Ok(r) => r.code == 0, Err(_) => false }
}

// Reinstalls the rollback copy with its own platform installer; "" when none is kept.
pub fn restore_previous(log: &str) -> Result<String, UpdateError> {
    let home = tool_home();
    let kept = releases(&sys::join(&home, "previous"));
    if kept.is_empty() { return Ok(String::new()); }
    let name = kept[kept.len() - 1].clone();
    let release = sys::join(&home, &format!("releases/{}", name));
    if let Err(e) = sys::mkdirs(&sys::parent(&release)) { return Err(oops("rollback_failed", &e)); }
    sys::remove_tree(&release);
    if let Err(e) = sys::rename(&sys::join(&home, &format!("previous/{}", name)), &release) { return Err(oops("rollback_failed", &e)); }
    sys::remove_tree(&sys::join(&home, "previous"));
    let version = name[8..].to_string();
    let script = if sys::is_macos() { "scripts/manage-macos.sh" } else { "scripts/install-linux.sh" };
    let mut argv: Vec<String> = vec!["/bin/bash".to_string(), sys::join(&release, script)];
    if sys::is_macos() { argv.push("install".to_string()); }
    let code = run_visible(&argv, &installer_env(&vec![("OVERSEER_BROWSER_PREBUILT_EXTENSION".to_string(), "1".to_string())]), log);
    if code != 0 { return Err(oops("rollback_failed", &format!("reinstalling {} failed (exit {}); run install.sh again", version, code))); }
    for other in releases(&sys::join(&home, "releases")) {
        if other != name { sys::remove_tree(&sys::join(&home, &format!("releases/{}", other))); }
    }
    let built = sys::join(&release, "extension/.output/chrome-mv3");
    if sys::is_dir(&built) {
        let staged = sys::join(&home, "extension.tmp");
        sys::remove_tree(&staged);
        if copy_tree(&built, &staged) {
            sys::remove_tree(&sys::join(&home, "extension"));
            let _ = sys::rename(&staged, &sys::join(&home, "extension"));
        }
    }
    Ok(version)
}

// Drops the rollback copy once a newer version ran a command successfully, or after 7 days.
pub fn prune_previous(current: &str, used: bool) -> bool {
    let previous = sys::join(&tool_home(), "previous");
    let info = match sys::stat(&previous) { Some(i) => i, None => return false };
    let age = sys::now_ms() - info.mtime_ns / 1000000;
    let mut older = true;
    for name in releases(&previous) { if !is_newer(current, &name[8..].to_string()) { older = false; } }
    if age > KEEP_PREVIOUS_MS || (used && older) { sys::remove_tree(&previous); return true; }
    false
}

fn fetch_assets(base: &str, folder: &str, bundle: &str) -> Result<(), UpdateError> {
    let sums_path = sys::join(folder, "SHA256SUMS");
    let root = base.trim_end_matches('/');
    let sums = match get(&format!("{}/SHA256SUMS", root), 65536, "application/octet-stream", &sums_path) {
        Ok(_) => match sys::read_text(&sums_path, 65536) { Some(t) => t, None => return Err(oops("download_failed", "SHA256SUMS could not be read; nothing was installed")) },
        Err(e) => return Err(oops("download_failed", &format!("{}; nothing was installed", e))),
    };
    for name in ["install.sh", bundle] {
        let target = sys::join(folder, name);
        if let Err(e) = get(&format!("{}/{}", root, name), 67108864, "application/octet-stream", &target) {
            return Err(oops("download_failed", &format!("{}; nothing was installed", e)));
        }
        let want = parse_sums(&sums, name);
        if want.is_empty() { return Err(oops("checksum_missing", &format!("SHA256SUMS has no entry for {}; nothing was installed", name))); }
        match std::crypto::sha256::file(&target) {
            Ok(got) => { if got != want { return Err(oops("checksum_mismatch", &format!("checksum mismatch for {}; nothing was installed", name))); } }
            Err(e) => return Err(oops("download_failed", &format!("{}; nothing was installed", e))),
        }
    }
    Ok(())
}

// Downloads, verifies against SHA256SUMS, runs the release's own installer, rolls back on failure.
pub fn install(current: &str, version: &str, log: &str) -> Result<Value, UpdateError> {
    if !is_newer(version, current) { return Err(oops("not_newer", &format!("{} is not a newer stable release than {}", version, current))); }
    let mut base = sys::env(BASE_ENV);
    let r = repo();
    if base.is_empty() && !r.is_empty() { base = format!("https://github.com/{}/releases/download/v{}", r, version); }
    if base.is_empty() { return Err(oops("no_release_repo", &format!("this build names no release repository; set {}=owner/repo", REPO_ENV))); }
    let folder = sys::join(&sys::temp_root(), &format!("overseer-browser-update-{}", sys::random_hex(8)));
    if let Err(e) = sys::mkdirs(&folder) { return Err(oops("download_failed", &e)); }
    let result = install_from(current, version, &base, &folder, log);
    sys::remove_tree(&folder);
    result
}

fn install_from(current: &str, version: &str, base: &str, folder: &str, log: &str) -> Result<Value, UpdateError> {
    fetch_assets(base, folder, "overseer-browser.tar.gz")?;
    let home = tool_home();
    let previous = keep_previous(current);
    let argv: Vec<String> = vec!["/bin/sh".to_string(), sys::join(folder, "install.sh")];
    let env = installer_env(&vec![(BASE_ENV.to_string(), format!("file://{}", folder)), ("OVERSEER_BROWSER_VERSION".to_string(), version.to_string()), (HOME_ENV.to_string(), home.clone())]);
    let code = run_visible(&argv, &env, log);
    if code != 0 || installed_version(&home, version) != version {
        let restored = if previous { restore_previous(log)? } else { String::new() };
        let kept = if restored.is_empty() { "the current version is unchanged".to_string() } else { format!("restored {}", restored) };
        return Err(oops("install_failed", &format!("the {} installer failed (exit {}); {}", version, code, kept)));
    }
    Ok(json!({"installed": version, "previous": current, "rollback": previous}))
}

fn ask(prompt: &str, fallback: bool) -> bool {
    sys::write_fd(2, &prompt.as_bytes().to_vec());
    let mut answer = String::new();
    loop {
        let mut byte: Vec<u8> = Vec::new();
        if sys::read_exact(0, 1, &mut byte) != 1 || byte[0] == b'\n' { break; }
        answer.push(byte[0] as char);
    }
    let answer = answer.trim().to_lowercase();
    if answer.is_empty() { fallback } else { answer.starts_with("y") }
}

// `overseer-browser update` for the one-step installer layout; messages go to stderr.
pub fn run_update(current: &str) -> Result<Value, UpdateError> {
    let interactive = sys::isatty(0) && sys::isatty(2);
    let state = match check_now(current) { Ok(s) => s, Err(e) => return Err(oops("check_failed", &e)) };
    if !state.error.is_empty() { return Err(oops("check_failed", &state.error)); }
    let latest = state.latest.clone();
    if !is_newer(&latest, current) {
        let value = if latest.is_empty() { Value::Null } else { json!(latest) };
        return Ok(json!({"state": "current", "current": current, "latest": value}));
    }
    sys::err_line(&format!("{} {} → {}", TOOL, current, latest));
    let notes = release_notes(&state.notes, 6, 500);
    if !notes.is_empty() { sys::err_line(&notes); }
    if interactive && !ask(&format!("Install {} now? [Y/n] ", latest), true) {
        return Ok(json!({"state": "declined", "current": current, "latest": latest}));
    }
    let result = install(current, &latest, "")?;
    let mut state = load_state();
    if interactive && !state.auto && !state.asked {
        state.auto = ask("Install future updates automatically? [y/N] ", false);
        state.asked = true;
        let _ = save_state(&state);
    }
    Ok(json!({"state": "installed", "current": current, "latest": latest, "installed": result["installed"], "previous": result["previous"], "rollback": result["rollback"], "auto": state.auto}))
}

pub fn trim_log(path: &str, limit: i64) {
    let info = match sys::stat(path) { Some(i) => i, None => return };
    if info.size <= limit { return; }
    let tail = match sys::read_at(path, info.size - limit / 2, limit / 2) { Ok(t) => t, Err(_) => return };
    let mut start: usize = 0;
    for i in 0..tail.len() { if tail[i] == b'\n' { start = i + 1; break; } }
    let mut kept: Vec<u8> = Vec::new();
    for i in start..tail.len() { kept.push(tail[i]); }
    sys::overwrite(path, &kept);
}

// Unattended install (auto-update or the popup); the running version keeps working on failure.
fn background_install(current: &str, version: &str) -> bool {
    let mut state = load_state();
    if state.installing == version && sys::now_s() - state.installing_at < INSTALL_STALE { return false; }
    state.installing = version.to_string();
    state.installing_at = sys::now_s();
    if save_state(&state).is_err() { return false; }
    let directory = cache_dir();
    let log = sys::join(&directory, LOG_FILE);
    trim_log(&log, LOG_LIMIT);
    append(&log, &format!("{} installing {} (current {})\n", sys::stamp(), version, current));
    let _ = sys::chmod(&log, 384);
    let failure = match install(current, version, &log) {
        Ok(_) => { append(&log, &format!("installed {}; it applies from the next command\n", version)); String::new() }
        Err(e) => one_line(&e.message),
    };
    trim_log(&log, LOG_LIMIT);
    let mut state = load_state();
    state.installing = String::new();
    state.auto_error = failure.clone();
    let _ = save_state(&state);
    failure.is_empty()
}

// The detached child: the daily check, then an opted-in or requested install.
pub fn background(args: &Vec<String>) -> i32 {
    if !(args.len() == 1 || args.len() == 3) || parse_version(&args[0]).is_none() { return 2; }
    if args.len() == 3 && (args[1] != "--install" || parse_version(&args[2]).is_none()) { return 2; }
    let current = args[0].clone();
    sys::lower_priority();
    let mut version = if args.len() == 3 { args[2].clone() } else { String::new() };
    if version.is_empty() {
        let state = match check_now(&current) { Ok(s) => s, Err(_) => return 1 };
        if !(state.auto && is_newer(&state.latest, &current) && state.skip != state.latest) { return 0; }
        version = state.latest.clone();
    }
    if install_kind(&current) != "release" {
        let mut state = load_state();
        state.auto_error = "automatic install needs the one-step installer layout".to_string();
        let _ = save_state(&state);
        return 1;
    }
    if background_install(&current, &version) { 0 } else { 1 }
}

// The native host's answer to the popup: local state only; network work goes to a child.
pub fn popup(current: &str, action: &str) -> Value {
    let mut state = load_state();
    let latest = state.latest.clone();
    if action == "check" || (action == "status" && automatic_checks() && due(&state)) {
        start_background_check(current, true);
    } else if action == "install" && is_newer(&latest, current) {
        spawn_background(&vec![current.to_string(), "--install".to_string(), latest.clone()]);
    } else if action == "skip" && !latest.is_empty() {
        state.skip = latest.clone();
        let _ = save_state(&state);
    } else if action == "auto_on" || action == "auto_off" {
        state.auto = action == "auto_on";
        state.asked = true;
        let _ = save_state(&state);
    } else if action == "checks_on" || action == "checks_off" {
        state.checks = action == "checks_on";
        let _ = save_state(&state);
    }
    let state = load_state();
    let latest = state.latest.clone();
    let newer = is_newer(&latest, current);
    let installing = newer && (action == "install" || (state.installing == latest && sys::now_s() - state.installing_at < INSTALL_STALE));
    let installed = newer && installed_version(&tool_home(), &latest) == latest;
    let problem = if state.auto_error.is_empty() { state.error.clone() } else { state.auto_error.clone() };
    let shown = if latest.is_empty() { Value::Null } else { json!(latest) };
    let notes = if newer { release_notes(&state.notes, 4, 300) } else { String::new() };
    json!({"available": newer && state.skip != latest, "current": current, "latest": shown, "notes": notes, "installing": installing,
           "installed": installed, "auto": state.auto, "checks": automatic_checks(), "error": cut(&problem, 200), "command": update_command(current)})
}

#[test]
fn versions_compare_numerically() {
    assert!(is_newer("v0.12.1", "0.12.0") && is_newer("0.100.0", "0.99.9"));
    assert!(!is_newer("0.12.0", "0.12.0") && !is_newer("1.0.0-rc1", "0.1.0") && !is_newer("1.0", "0.1.0"));
}

#[test]
fn checksums_are_exact() {
    let h = std::crypto::sha256::str("x");
    assert_eq!(parse_sums(&format!("{}  *install.sh\n", h), "install.sh"), h);
    assert_eq!(parse_sums(&format!("{}  other\n", h), "install.sh"), "");
}

#[test]
fn state_and_popup_stay_local() {
    let dir = sys::join(&sys::temp_root(), &format!("ob-up-{}", sys::random_hex(6)));
    std::env::set_var("OVERSEER_BROWSER_CACHE_DIR", &dir);
    std::env::set_var("OVERSEER_BROWSER_NO_UPDATE_CHECK", "1");
    let mut s = load_state();
    s.latest = "99.0.0".to_string();
    save_state(&s).unwrap();
    assert_eq!(sys::lstat(&sys::join(&dir, "update-check.json")).unwrap().mode, 384);
    let answer = popup("0.12.0", "skip");
    assert_eq!(answer["available"].as_bool(), Some(false));
    assert_eq!(answer["checks"].as_bool(), Some(false));
    assert!(notice("0.12.0").is_empty());
    remove_state();
    sys::remove_tree(&dir);
}
