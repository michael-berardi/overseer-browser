// Foreground evidence composition over the session-scoped transport, and video export.
use serde_json::{json, Value};
use crate::sys;
use crate::protocol;
use crate::temp::{self, Tracked};
use crate::errors::{CliError, fail};

pub struct Bound { pub session_key: String, pub timeout_ms: i64 }

fn call(bound: &Bound, command: &str, params: &Value) -> Result<Value, CliError> {
    crate::cli::request_once(command, params, bound.timeout_ms, "", &bound.session_key)
}

fn save_json(path: &str, value: &Value, tracked: &mut Option<Tracked>) -> Result<(), String> {
    let text = format!("{}\n", serde_json::to_string_pretty(value).unwrap());
    match tracked {
        Some(t) => temp::write_bytes(t, path, &text.as_bytes().to_vec()),
        None => sys::atomic_text(path, &text, 384),
    }
}

fn ffmpeg_path() -> String { match sys::which("ffmpeg", &sys::env("PATH")) { Some(p) => p, None => String::new() } }
fn ffprobe_path() -> String { match sys::which("ffprobe", &sys::env("PATH")) { Some(p) => p, None => String::new() } }

fn words(list: &str) -> Vec<String> { list.split(" ").map(|s| s.to_string()).collect() }

fn probe_mp4(ffmpeg: &str) -> bool {
    let lease = match temp::staging() { Ok(l) => l, Err(_) => return false };
    let probe = sys::join(&lease.directory, "probe.mp4");
    let mut argv: Vec<String> = vec![ffmpeg.to_string()];
    for a in words("-nostdin -v error -f lavfi -i color=size=16x16:rate=1 -frames:v 1 -c:v libx264 -pix_fmt yuv420p") { argv.push(a); }
    argv.push(probe.clone());
    let ok = match sys::run(&argv, &sys::environment(), 15000) {
        Ok(r) => r.code == 0 && match sys::stat(&probe) { Some(i) => i.size > 0, None => false },
        Err(_) => false,
    };
    temp::release(&lease);
    ok
}

pub fn recording_doctor() -> Value {
    let ffmpeg = ffmpeg_path();
    let mut verified = false;
    if !ffmpeg.is_empty() {
        let argv: Vec<String> = vec![ffmpeg.clone(), "-hide_banner".to_string(), "-encoders".to_string()];
        if let Ok(r) = sys::run(&argv, &sys::environment(), 10000) { if r.out.contains("libx264") { verified = probe_mp4(&ffmpeg); } }
    }
    json!({"ffmpeg": !ffmpeg.is_empty(), "ffprobe": !ffprobe_path().is_empty(), "mp4_h264": verified,
           "browser_codec": "checked with MediaRecorder.isTypeSupported on consent", "live_capture_verified": false})
}

// Reports observed runtime facts; the source host version is never presented as loaded.
pub fn doctor(bound: &Bound, version: &str) -> Value {
    let status = match call(bound, "health.status", &json!({})) { Ok(s) => s, Err(e) => protocol::failure(&e.code, &e.message) };
    let ok = protocol::flag(&status, "ok") == Some(true);
    let observed = if ok { status["result"].clone() } else { json!({}) };
    let mut drift = json!({});
    let mut drifted = false;
    for name in ["extension", "host"] {
        let key = format!("{}_version", name);
        let value = match observed.get(&key) { Some(v) => v.clone(), None => Value::Null };
        let state = if value.is_null() { "unknown" } else if value.as_str() == Some(version) { "match" } else { "drift" };
        if state == "drift" { drifted = true; }
        protocol::put(&mut drift, name, json!({"expected": version, "observed": value, "state": state}));
    }
    json!({"ok": ok && !drifted, "result": {
        "cli_version": version, "host_source_version": crate::host::HOST_VERSION, "version_checks": drift, "runtime_status": status,
        "capture": {"qa_pack": true, "screenshot_timelapse": true,
            "video_recording": "user-consented native tab capture; source capability, not live verification",
            "recording_preflight": recording_doctor(),
            "network": "Resource Timing metadata plus bounded sendBeacon metadata after network start; no bodies",
            "console": "Only entries captured after console start"}}})
}

struct Run { directory: String, bound: Bound, tab_id: i64, started: i64, deadline: i64, budget: i64, byte_budget: i64, manifest: Value, artifacts: Vec<Value>, errors: Vec<Value> }

fn save_manifest(run: &mut Run, tracked: &mut Option<Tracked>) -> Result<(), String> {
    protocol::put(&mut run.manifest, "artifacts", json!(run.artifacts));
    protocol::put(&mut run.manifest, "errors", json!(run.errors));
    save_json(&sys::join(&run.directory, "manifest.json"), &run.manifest, tracked)
}

fn bounded(run: &mut Run, command: &str, params: &Value) -> Value {
    if sys::mono_ms() >= run.deadline { return protocol::failure("evidence_error", "Evidence capture time budget exhausted"); }
    match call(&run.bound, command, params) {
        Ok(response) => {
            run.budget += response.to_string().len() as i64 * 2 + 8192;
            if run.budget > run.byte_budget - 65536 { return protocol::failure("evidence_error", "Evidence output byte budget exhausted"); }
            response
        }
        Err(e) => protocol::failure(&e.code, &e.message),
    }
}

fn capture(run: &mut Run, tracked: &mut Option<Tracked>, name: &str, command: &str, params: Value, image: bool) -> Result<(), String> {
    let mut params = params;
    if run.tab_id > 0 { protocol::put(&mut params, "tab_id", json!(run.tab_id)); }
    let offset = (sys::mono_ms() - run.started) as f64 / 1000.0;
    let mut response = bounded(run, command, &params);
    if image {
        let path = sys::join(&run.directory, name);
        response = match crate::commands::materialize(&response, &path, tracked) { Ok(v) => v, Err(e) => protocol::failure(&e.code, &e.message) };
    }
    let metadata = if image { format!("{}.json", name) } else { name.to_string() };
    save_json(&sys::join(&run.directory, &metadata), &response, tracked)?;
    let ok = protocol::flag(&response, "ok") == Some(true);
    let file = if ok { json!(name) } else { Value::Null };
    run.artifacts.push(json!({"file": file, "response": metadata, "command": command, "offset_seconds": offset, "ok": ok}));
    if !ok {
        let e = match response.get("error") { Some(e) => e.clone(), None => json!({"code": "invalid_response"}) };
        run.errors.push(json!({"command": command, "error": e}));
    }
    save_manifest(run, tracked)
}

// Refuses an existing destination, so earlier evidence and symlinked trees are safe.
pub fn collect(directory: &str, bound: Bound, version: &str, tab_id: i64, frames: i64, interval: f64, byte_budget: i64, tracked: &mut Option<Tracked>) -> Result<Value, String> {
    let mut directory = sys::absolute(directory);
    for part in directory.split("/") { if part == ".." { return Err("evidence path must not contain parent traversal".to_string()); } }
    // macOS /tmp and /var are system aliases; only those roots are resolved.
    for alias in ["/tmp", "/var"] {
        if directory.starts_with(&format!("{}/", alias)) { directory = format!("{}{}", sys::resolve(alias), directory[alias.len()..].to_string()); break; }
    }
    let mut parents: Vec<String> = Vec::new();
    let mut up = sys::parent(&directory);
    while up != "/" { parents.push(up.clone()); up = sys::parent(&up); }
    let mut at = parents.len();
    while at > 0 {
        at -= 1;
        if sys::is_link(&parents[at]) { return Err("evidence path must not contain symlink parents".to_string()); }
        if !sys::exists(&parents[at]) { sys::mkdir(&parents[at], 448); }
    }
    let made = sys::mkdir(&directory, 448);
    if made < 0 { return Err(format!("cannot create {}: {}", directory, sys::reason(made))); }
    if let Some(t) = tracked { temp::directory_created(t, &directory)?; }
    let kind = if frames > 0 { "timelapse" } else { "qa_pack" };
    let mut manifest = json!({"schema_version": 1, "cli_version": version, "session_key": bound.session_key, "started_unix": sys::now_s(), "kind": kind,
        "artifacts": [], "errors": [], "complete": false,
        "limitations": ["Sequential, not an atomic page capture", "Visible viewport only; console requires prior console start",
                        "Network is Resource Timing metadata, plus sendBeacon metadata only when network start was used; no bodies"]});
    if frames > 0 {
        protocol::put(&mut manifest, "requested_frames", json!(frames));
        protocol::put(&mut manifest, "minimum_interval_seconds", json!(interval));
    }
    let mut run = Run { directory: directory.clone(), bound: bound, tab_id: tab_id, started: sys::mono_ms(), deadline: sys::mono_ms() + (temp::ACTIVE_TTL - 310) * 1000,
        budget: 0, byte_budget: byte_budget, manifest: manifest, artifacts: Vec::new(), errors: Vec::new() };
    save_manifest(&mut run, tracked)?;
    if frames > 0 {
        for index in 0..frames {
            let start = sys::mono_ms();
            capture(&mut run, tracked, &format!("frame-{:04}.png", index), "screenshot.visible", json!({"format": "png"}), true)?;
            if index + 1 < frames { sys::sleep_ms((interval * 1000.0) as i64 - (sys::mono_ms() - start)); }
        }
    } else {
        capture(&mut run, tracked, "snapshot.json", "snapshot", json!({}), false)?;
        capture(&mut run, tracked, "screenshot.png", "screenshot.visible", json!({"format": "png"}), true)?;
        capture(&mut run, tracked, "console.json", "console.read", json!({}), false)?;
        capture(&mut run, tracked, "network.json", "network.read", json!({"limit": 200}), false)?;
    }
    let complete = run.errors.is_empty();
    protocol::put(&mut run.manifest, "elapsed_seconds", json!((sys::mono_ms() - run.started) as f64 / 1000.0));
    protocol::put(&mut run.manifest, "complete", json!(complete));
    save_manifest(&mut run, tracked)?;
    Ok(json!({"ok": complete, "result": {"directory": directory, "manifest": sys::join(&directory, "manifest.json"), "errors": run.errors}}))
}

fn record_call(bound: &Bound, command: &str, params: Value) -> Result<Value, CliError> {
    let response = call(bound, command, &params)?;
    if protocol::flag(&response, "ok") != Some(true) { return Err(fail("recording_error", &response["error"].to_string())); }
    Ok(response["result"].clone())
}

fn recording_error(message: &str) -> CliError { fail("recording_error", message) }

fn write_video(bound: &Bound, state: &Value, path: &str, directory: &str, tracked: &mut Option<Tracked>) -> Result<Value, CliError> {
    let size = match protocol::int(state, "bytes") { Some(n) => n, None => -1 };
    let count = match protocol::int(state, "chunks") { Some(n) => n, None => -1 };
    if size <= 0 || size > 67108864 || count != (size + 196607) / 196608 { return Err(recording_error("Invalid recording bounds")); }
    let source = sys::join(directory, "capture.webm");
    let mut data: Vec<u8> = Vec::new();
    for index in 0..count {
        let chunk = record_call(bound, "record.chunk", json!({"index": index}))?;
        let encoded = protocol::text(&chunk, "data");
        if !protocol::is_text(&chunk, "data") || encoded.len() > 262144 { return Err(recording_error("Oversized recording chunk")); }
        let bytes = match std::encoding::base64::decode(&encoded) { Ok(b) => b, Err(e) => return Err(recording_error(&e)) };
        let left = size - data.len() as i64;
        let expected = if left < 196608 { left } else { 196608 };
        if protocol::int(&chunk, "index") != Some(index) || bytes.len() as i64 != expected { return Err(recording_error("Invalid recording chunk")); }
        for b in &bytes { data.push(*b); }
    }
    if data.len() as i64 != size { return Err(recording_error("Truncated recording")); }
    if let Err(e) = sys::write_new(&source, &data, 384) { return Err(recording_error(&e)); }
    let mp4 = path.to_lowercase().ends_with(".mp4");
    let mut output = source.clone();
    if mp4 {
        output = sys::join(directory, "capture.mp4");
        let mut argv: Vec<String> = vec![ffmpeg_path(), "-nostdin".to_string(), "-v".to_string(), "error".to_string(), "-i".to_string(), source.clone()];
        for a in words("-an -c:v libx264 -pix_fmt yuv420p -movflags +faststart -fs 67108864") { argv.push(a); }
        argv.push(output.clone());
        match sys::run(&argv, &sys::environment(), 360000) {
            Ok(r) => { if r.code != 0 { return Err(recording_error(&format!("ffmpeg failed (exit {}): {}", r.code, r.out.trim()))); } }
            Err(e) => return Err(recording_error(&e)),
        }
    }
    let limit: i64 = if mp4 { 66060288 } else { 67108865 };
    let written = match sys::stat(&output) { Some(i) => i.size, None => 0 };
    if written <= 0 || written >= limit { return Err(recording_error("Output exceeds disk limit or is empty")); }
    let mut evidence = json!({"encoded_frame_count": null, "note": "No frame-rate parity claim without decoded frame evidence"});
    let probe = ffprobe_path();
    if !probe.is_empty() {
        let mut argv: Vec<String> = vec![probe];
        for a in words("-v error -count_frames -select_streams v:0 -show_entries stream=codec_name,width,height,avg_frame_rate,nb_read_frames,duration -of json") { argv.push(a); }
        argv.push(output.clone());
        match sys::run(&argv, &sys::environment(), 360000) {
            Ok(r) => match serde_json::from_str::<Value>(&r.out) { Ok(v) => { if r.code != 0 { return Err(recording_error("ffprobe failed")); } evidence = v } Err(_) => return Err(recording_error("ffprobe failed")) },
            Err(e) => return Err(recording_error(&e)),
        }
    }
    let _ = sys::chmod(&output, 384);
    // Atomic, never over an existing file.
    let published = match tracked { Some(t) => temp::publish(t, &output, path, true), None => sys::hard_link(&output, path) };
    if let Err(e) = published { return Err(recording_error(&e)); }
    Ok(evidence)
}

pub fn export(bound: &Bound, destination: &str, tracked: &mut Option<Tracked>) -> Result<Value, CliError> {
    let path = sys::expand(destination);
    let lower = path.to_lowercase();
    if !(lower.ends_with(".webm") || lower.ends_with(".mp4")) || !sys::is_dir(&sys::parent(&path)) || sys::lstat(&path).is_some() {
        return Err(recording_error("Output must be a new .webm or .mp4 file in an existing directory"));
    }
    if lower.ends_with(".mp4") && recording_doctor()["mp4_h264"].as_bool() != Some(true) { return Err(recording_error("MP4 requires installed ffmpeg with libx264")); }
    let state = record_call(bound, "record.stop", json!({}))?;
    let reason = protocol::text(&state, "reason");
    let result = if protocol::text(&state, "phase") != "stopped" || reason == "byte_limit" || reason == "encoder_error" {
        Err(recording_error(&format!("Recording is not exportable: {}", state.to_string())))
    } else {
        match temp::staging() {
            Ok(lease) => { let r = write_video(bound, &state, &path, &lease.directory, tracked); temp::release(&lease); r }
            Err(e) => Err(recording_error(&e)),
        }
    };
    // The recorder's own retention deadline remains the fallback.
    let _ = record_call(bound, "record.clear", json!({}));
    let evidence = result?;
    Ok(json!({"ok": true, "result": {"path": path, "capture": state, "encoded_evidence": evidence}}))
}
