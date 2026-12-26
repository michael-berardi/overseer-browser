// Private, identity-checked registry for tool-created OS-temp outputs, and the media staging
// leases. Nothing is deleted by traversal: only registered, unchanged regular files.
use serde_json::{json, Value};
use crate::sys;
use crate::protocol;

pub const TTL: i64 = 900;
pub const ACTIVE_TTL: i64 = 7200;
const MAX_COUNT: i64 = 512;
const MAX_BYTES: i64 = 536870912;
const META_LIMIT: i64 = 1048576;
const STAGING_TTL_MS: i64 = 900000;
const STAGING_COUNT: usize = 4;
const STAGING_BYTES: i64 = 536870912;
const LEASE_BYTES: i64 = 134217728;

fn under(path: &str, root: &str) -> bool { path == root || path.starts_with(&format!("{}/", root)) }

pub fn eligible(path: &str) -> bool {
    let full = sys::absolute(path);
    let mut roots: Vec<String> = vec![sys::temp_root()];
    for r in ["/tmp", "/var/tmp"] { roots.push(sys::resolve(r)); }
    // A file symlink must not make a temp destination pass for a durable export elsewhere.
    let resolved = if sys::is_dir(&full) && !sys::is_link(&full) { sys::resolve(&full) } else { sys::join(&sys::resolve(&sys::parent(&full)), &sys::base(&full)) };
    for root in &roots { if under(&resolved, root) { return true; } }
    false
}

fn private_root(name: &str) -> Result<String, String> {
    let root = sys::join(&sys::temp_root(), &format!("{}-{}", name, sys::uid()));
    sys::mkdir(&root, 448);
    match sys::lstat(&root) {
        Some(i) => { if !i.is_dir() || !i.private() { return Err("Unsafe managed temp directory".to_string()); } }
        None => return Err("cannot create the managed temp directory".to_string()),
    }
    Ok(root)
}

struct Registry { root: String, lock: i64, rows: Vec<Value> }

fn open_registry() -> Result<Registry, String> {
    let root = private_root("overseer-outputs-v1")?;
    let lock = sys::lock(&sys::join(&root, "registry.lock"), false)?;
    match load_rows(&root) {
        Ok(rows) => Ok(Registry { root: root, lock: lock, rows: rows }),
        Err(e) => { sys::unlock(lock); Err(e) }
    }
}

fn load_rows(root: &str) -> Result<Vec<Value>, String> {
    let mut rows: Vec<Value> = Vec::new();
    let file = sys::join(root, "registry.json");
    if let Some(i) = sys::lstat(&file) {
        if !i.is_file() || i.links != 1 || !i.private() { return Err("Unsafe output metadata".to_string()); }
        let data = sys::read_bytes(&file, META_LIMIT)?;
        if !data.is_empty() {
            let text = match sys::text_of(&data) { Some(t) => t, None => return Err("Invalid output metadata".to_string()) };
            let value = match serde_json::from_str::<Value>(&text) { Ok(v) => v, Err(_) => return Err("Invalid output metadata".to_string()) };
            match value.as_array() { Some(a) => { for r in a { rows.push(r.clone()); } } None => return Err("Invalid output metadata".to_string()) }
        }
    }
    // Only this private journal's own debris.
    for name in sys::list(root) {
        if name.starts_with("registry-") && name.ends_with(".part") { sys::unlink(&sys::join(root, &name)); }
    }
    Ok(rows)
}

fn close_registry(registry: &Registry) -> Result<(), String> {
    let text = json!(registry.rows).to_string();
    let result = if text.len() as i64 > META_LIMIT {
        Err("Output metadata exceeds size limit".to_string())
    } else {
        let temporary = sys::join(&registry.root, &format!("registry-{}.part", sys::random_hex(16)));
        let written = match sys::write_new(&temporary, &text.as_bytes().to_vec(), 384) {
            Ok(_) => sys::rename(&temporary, &sys::join(&registry.root, "registry.json")),
            Err(e) => Err(e),
        };
        sys::unlink(&temporary);
        written
    };
    sys::unlock(registry.lock);
    result
}

fn identity(path: &str) -> Option<Vec<i64>> {
    let i = sys::lstat(path)?;
    if !i.is_file() || !i.mine() { return None; }
    Some(vec![i.dev, i.ino, i.size, i.mtime_ns, i.ctime_ns])
}

fn numbers(v: &Value) -> Vec<i64> {
    let mut out: Vec<i64> = Vec::new();
    if let Some(a) = v.as_array() { for x in a { out.push(match x.as_i64() { Some(n) => n, None => -1 }); } }
    out
}
fn items(v: &Value, key: &str) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    if let Some(a) = v[key].as_array() { for x in a { out.push(x.clone()); } }
    out
}
fn number(v: &Value, key: &str) -> i64 { match v.get(key) { Some(x) => match x.as_f64() { Some(f) => f as i64, None => 0 }, None => 0 } }

// Removes an expired row's files; true when the row must stay for a later try.
fn reap_row(row: &Value) -> bool {
    let mut failed = false;
    for item in items(row, "files") {
        let path = protocol::text(&item, "path");
        // The parent must still resolve identically: never follow a replaced directory.
        if sys::resolve(&path) != path || !eligible(&path) { continue; }
        let actual = match identity(&path) { Some(a) => a, None => continue };
        let want = numbers(&item["identity"]);
        if want.len() != 5 { continue; }
        let pending = protocol::flag(&item, "pending") == Some(true);
        let mut matches = actual[0] == want[0] && actual[1] == want[1] && actual[2] == want[2] && actual[3] == want[3];
        if !pending { matches = matches && actual[4] == want[4]; }
        if !matches { continue; }
        let links = match sys::lstat(&path) { Some(i) => i.links, None => 0 };
        if links == 1 {
            if !sys::unlink(&path) && sys::lstat(&path).is_some() { failed = true; }
        } else if pending {
            failed = true;
        }
    }
    let dirs = items(row, "directories");
    let mut at = dirs.len();
    while at > 0 {
        at -= 1;
        let path = protocol::text(&dirs[at], "path");
        let want = numbers(&dirs[at]["identity"]);
        if let Some(i) = sys::lstat(&path) {
            // Never recursive: unrelated additions stay.
            if i.is_dir() && want.len() == 2 && i.dev == want[0] && i.ino == want[1] { sys::rmdir(&path); }
        }
    }
    failed
}

fn reap(rows: &mut Vec<Value>, now: i64) {
    let mut remaining: Vec<Value> = Vec::new();
    for row in rows.iter() {
        if number(row, "expires") > now || reap_row(row) { remaining.push(row.clone()); }
    }
    rows.clear();
    for r in remaining { rows.push(r); }
}

pub fn reap_outputs() -> Result<(), String> {
    let mut registry = open_registry()?;
    reap(&mut registry.rows, sys::now_ms() / 1000);
    close_registry(&registry)
}

// A reservation made before writing; writers publish through it and finish it.
#[derive(Clone)]
pub struct Tracked { pub token: String, pub byte_limit: i64, pub count: i64, pub files: Vec<String>, pub directories: Vec<String> }

pub fn reserve(path: &str, keep: bool, byte_limit: i64, count: i64) -> Result<Option<Tracked>, String> {
    if keep || !eligible(path) { return Ok(None); }
    let token = sys::random_hex(16);
    let now = sys::now_ms() / 1000;
    let mut registry = open_registry()?;
    reap(&mut registry.rows, now);
    let mut attempted: Vec<String> = Vec::new();
    loop {
        let mut bytes = byte_limit;
        let mut total = count;
        for r in &registry.rows { bytes += number(r, "bytes"); total += number(r, "count"); }
        if bytes <= MAX_BYTES && total <= MAX_COUNT { break; }
        let mut oldest: i64 = -1;
        let mut expires: i64 = 0;
        for i in 0..registry.rows.len() {
            let r = registry.rows[i].clone();
            if protocol::flag(&r, "active") == Some(true) || attempted.contains(&protocol::text(&r, "token")) { continue; }
            if oldest < 0 || number(&r, "expires") < expires { oldest = i as i64; expires = number(&r, "expires"); }
        }
        if oldest < 0 {
            close_registry(&registry)?;
            return Err("Managed temp output quota occupied by active work or failed cleanup; retry later".to_string());
        }
        let mut row = registry.rows[oldest as usize].clone();
        attempted.push(protocol::text(&row, "token"));
        protocol::put(&mut row, "expires", json!(now));
        registry.rows[oldest as usize] = row;
        reap(&mut registry.rows, now);
    }
    registry.rows.push(json!({"token": token, "active": true, "expires": now + ACTIVE_TTL, "bytes": byte_limit, "count": count, "files": []}));
    close_registry(&registry)?;
    Ok(Some(Tracked { token: token, byte_limit: byte_limit, count: count, files: Vec::new(), directories: Vec::new() }))
}

fn row_index(rows: &Vec<Value>, token: &str) -> i64 {
    for i in 0..rows.len() { if protocol::text(&rows[i], "token") == token { return i as i64; } }
    -1
}

fn record(token: &str, key: &str, entry: Value, replace: &str) -> Result<(), String> {
    let mut registry = open_registry()?;
    let at = row_index(&registry.rows, token);
    if at < 0 { sys::unlock(registry.lock); return Err("Temp output reservation was lost".to_string()); }
    let mut row = registry.rows[at as usize].clone();
    let mut list: Vec<Value> = Vec::new();
    for x in items(&row, key) { if replace.is_empty() || protocol::text(&x, "path") != replace { list.push(x); } }
    list.push(entry);
    protocol::put(&mut row, key, json!(list));
    registry.rows[at as usize] = row;
    close_registry(&registry)
}

pub fn directory_created(tracked: &mut Tracked, path: &str) -> Result<(), String> {
    let path = sys::resolve(path);
    let info = match sys::lstat(&path) { Some(i) => i, None => return Err(format!("missing directory {}", path)) };
    if tracked.directories.contains(&path) { return Ok(()); }
    if tracked.directories.len() as i64 + tracked.files.len() as i64 + 1 > tracked.count { return Err("Temp output exceeded reserved count".to_string()); }
    record(&tracked.token, "directories", json!({"path": path, "identity": [info.dev, info.ino]}), "")?;
    tracked.directories.push(path);
    Ok(())
}

// Write-ahead publication: the final pathname is registered before it can hold any bytes.
pub fn publish(tracked: &mut Tracked, source: &str, destination: &str, no_clobber: bool) -> Result<(), String> {
    let full = sys::absolute(destination);
    let destination = sys::join(&sys::resolve(&sys::parent(&full)), &sys::base(&full));
    if sys::is_link(&destination) || !eligible(&destination) { return Err("Unsafe temporary publication destination".to_string()); }
    let before = match identity(source) { Some(i) => i, None => return Err("Output is not an owned regular file".to_string()) };
    let mut others: i64 = 0;
    let mut used: i64 = 0;
    for f in &tracked.files {
        if f != &destination { others += 1; if let Some(i) = sys::stat(f) { if i.is_file() { used += i.size; } } }
    }
    if used + before[2] > tracked.byte_limit || others + tracked.directories.len() as i64 + 1 > tracked.count {
        return Err("Temp output exceeded reserved bounds".to_string());
    }
    record(&tracked.token, "files", json!({"path": destination, "identity": before, "pending": true}), "")?;
    if no_clobber {
        sys::hard_link(source, &destination)?;
        sys::unlink(source);
    } else {
        sys::rename(source, &destination)?;
    }
    // Rename may change ctime; never adopt a concurrent replacement or content edit.
    let mut actual = match identity(&destination) { Some(a) => a, None => before.clone() };
    if !(actual[0] == before[0] && actual[1] == before[1] && actual[2] == before[2] && actual[3] == before[3]) { actual = before.clone(); }
    record(&tracked.token, "files", json!({"path": destination, "identity": actual}), &destination)?;
    if !tracked.files.contains(&destination) { tracked.files.push(destination); }
    Ok(())
}

pub fn write_bytes(tracked: &mut Tracked, destination: &str, data: &Vec<u8>) -> Result<(), String> {
    if data.len() as i64 > tracked.byte_limit { return Err("Temp output exceeded reserved bounds".to_string()); }
    let full = sys::absolute(destination);
    let mut missing: Vec<String> = Vec::new();
    let mut up = sys::parent(&full);
    while !sys::exists(&up) { missing.push(up.clone()); up = sys::parent(&up); }
    let key = sys::join(&sys::resolve(&sys::parent(&full)), &sys::base(&full));
    let extra: i64 = if tracked.files.contains(&key) { 0 } else { 1 };
    if (tracked.files.len() + tracked.directories.len() + missing.len()) as i64 + extra > tracked.count {
        return Err("Temp output exceeded reserved count".to_string());
    }
    let mut at = missing.len();
    while at > 0 {
        at -= 1;
        if sys::mkdir(&missing[at], 448) == 0 { directory_created(tracked, &missing[at])?; }
    }
    let lease = staging()?;
    let source = sys::join(&lease.directory, "output");
    let result = match sys::write_new(&source, data, 384) {
        Ok(_) => publish(tracked, &source, &full, false),
        Err(e) => Err(e),
    };
    release(&lease);
    result
}

// Shrinks the reservation to what was written and starts its 15 minute life.
pub fn finish(tracked: &Tracked) -> Result<(), String> {
    let mut registry = open_registry()?;
    let at = row_index(&registry.rows, &tracked.token);
    if at < 0 { sys::unlock(registry.lock); return Ok(()); }
    let mut row = registry.rows[at as usize].clone();
    // Keep the publication-time identity: an operator edit is never adopted.
    let files = items(&row, "files");
    let dirs = items(&row, "directories");
    let mut bytes: i64 = 0;
    for f in &files { let id = numbers(&f["identity"]); if id.len() == 5 { bytes += id[2]; } }
    let total = (files.len() + dirs.len()) as i64;
    protocol::put(&mut row, "active", json!(false));
    protocol::put(&mut row, "bytes", json!(bytes));
    protocol::put(&mut row, "count", json!(total));
    protocol::put(&mut row, "expires", json!(sys::now_ms() / 1000 + TTL));
    if files.is_empty() && dirs.is_empty() {
        let mut rest: Vec<Value> = Vec::new();
        for i in 0..registry.rows.len() { if i as i64 != at { rest.push(registry.rows[i].clone()); } }
        registry.rows = rest;
    } else {
        registry.rows[at as usize] = row;
    }
    close_registry(&registry)?;
    if files.len() as i64 > tracked.count || bytes > tracked.byte_limit { return Err("Temp output exceeded reserved bounds".to_string()); }
    Ok(())
}

pub fn default_screenshot() -> String { format!("/tmp/screenshots/overseer-screenshot-{}.png", sys::random_hex(16)) }

pub fn expires(path: &str, keep: bool) -> Value {
    if !keep && eligible(path) { json!(sys::now_s() + TTL as f64) } else { Value::Null }
}

pub fn add_metadata(result: &mut Value, path: &str, keep: bool) {
    protocol::put(result, "path", json!(sys::absolute(path)));
    protocol::put(result, "expires_unix", expires(path, keep));
}

pub struct Lease { pub directory: String, lock: i64 }

fn lease_names(root: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for name in sys::list(root) { if name.starts_with("lease-") { out.push(sys::join(root, &name)); } }
    out
}

fn clear_lease(directory: &str) {
    // The marker goes last, so a failed removal can be retried.
    for name in sys::list(directory) { if name != ".lease" { sys::remove_tree(&sys::join(directory, &name)); } }
    sys::remove_tree(directory);
}

pub fn reap_staging() -> Result<(), String> {
    let root = private_root("overseer-media-v1")?;
    let lock = sys::lock(&sys::join(&root, ".lock"), false)?;
    for directory in lease_names(&root) {
        if !sys::is_dir(&directory) || sys::is_link(&directory) { continue; }
        let marker = sys::join(&directory, ".lease");
        let age = match sys::lstat(&marker) { Some(i) => if i.is_file() && i.mine() { sys::now_ms() - i.mtime_ns / 1000000 } else { -1 }, None => -1 };
        if age < STAGING_TTL_MS { continue; }
        if let Ok(held) = sys::lock(&marker, true) {
            clear_lease(&directory);
            sys::unlock(held);
        }
    }
    sys::unlock(lock);
    Ok(())
}

// A disposable staging folder: writers keep within 128 MiB and release within 15 minutes.
pub fn staging() -> Result<Lease, String> {
    reap_staging()?;
    let root = private_root("overseer-media-v1")?;
    let lock = sys::lock(&sys::join(&root, ".lock"), false)?;
    let entries = lease_names(&root);
    let mut total: i64 = 0;
    for d in &entries {
        for name in sys::list(d) { if let Some(i) = sys::lstat(&sys::join(d, &name)) { if i.is_file() { total += i.size; } } }
    }
    if entries.len() >= STAGING_COUNT || total + LEASE_BYTES > STAGING_BYTES {
        sys::unlock(lock);
        return Err("Managed media staging quota exhausted".to_string());
    }
    let directory = sys::join(&root, &format!("lease-{}", sys::random_hex(16)));
    sys::mkdir(&directory, 448);
    let held = sys::lock(&sys::join(&directory, ".lease"), false);
    sys::unlock(lock);
    match held { Ok(fd) => Ok(Lease { directory: directory, lock: fd }), Err(e) => Err(e) }
}

pub fn release(lease: &Lease) {
    clear_lease(&lease.directory);
    if sys::exists(&lease.directory) { sys::touch_epoch(&sys::join(&lease.directory, ".lease")); }
    sys::unlock(lease.lock);
}

#[test]
fn outputs_are_registered_and_reaped_only_when_unchanged() {
    let root = sys::join(&sys::temp_root(), &format!("ob-out-{}", sys::random_hex(6)));
    let one = sys::join(&root, "one.txt");
    let two = sys::join(&root, "two.txt");
    let mut t = reserve(&root, false, 1024, 8).unwrap().unwrap();
    write_bytes(&mut t, &one, &b"one".to_vec()).unwrap();
    write_bytes(&mut t, &two, &b"two".to_vec()).unwrap();
    assert!(write_bytes(&mut t, &sys::join(&root, "big"), &vec![0u8; 2000]).is_err());
    finish(&t).unwrap();
    std::fs::write(&two, "edited by the operator").unwrap();
    let mut registry = open_registry().unwrap();
    let at = row_index(&registry.rows, &t.token);
    let mut row = registry.rows[at as usize].clone();
    protocol::put(&mut row, "expires", json!(0));
    registry.rows[at as usize] = row;
    close_registry(&registry).unwrap();
    reap_outputs().unwrap();
    assert!(!sys::exists(&one));
    assert!(sys::exists(&two));
    sys::remove_tree(&root);
    assert!(reserve("/usr/local/x", false, 1, 1).unwrap().is_none());
}

#[test]
fn staging_leases_are_private_and_released() {
    let lease = staging().unwrap();
    assert_eq!(sys::lstat(&lease.directory).unwrap().mode, 448);
    release(&lease);
    assert!(!sys::exists(&lease.directory));
}
