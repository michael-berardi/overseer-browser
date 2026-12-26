// Installer maintenance that shell cannot do safely: pruning old runtime copies and putting the
// installed extension into the folder Chrome loaded.
use serde_json::{json, Value};
use crate::sys;
use crate::protocol;

const MONTH: f64 = 2592000.0;

fn runtime_name(name: &str) -> bool { name.starts_with("runtime-") && protocol::charset(&name[8..].to_string(), "_-", 64) }

// The runtime tree a path lies in, or the path itself when it is outside the runtimes folder.
fn tree_of(reference: &str, root: &str) -> String {
    let resolved = sys::resolve(reference);
    let real = sys::resolve(root);
    let prefix = format!("{}/", real);
    if !resolved.starts_with(&prefix) { return resolved; }
    let rest = resolved[prefix.len()..].to_string();
    let first = match rest.find("/") { Some(i) => rest[..i].to_string(), None => rest };
    sys::join(&real, &first)
}

// Every `<root>/runtime-X` named inside a text.
fn named(text: &str, root: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let marker = format!("{}/runtime-", root);
    let mut rest = text.to_string();
    loop {
        let at = match rest.find(marker.as_str()) { Some(a) => a, None => break };
        let tail = rest[at + marker.len()..].to_string();
        let mut id = String::new();
        for c in tail.chars() { if c.is_ascii_alphanumeric() || c == '_' || c == '-' { id.push(c); } else { break; } }
        if !id.is_empty() { out.push(format!("{}{}", marker, id)); }
        rest = tail;
    }
    out
}

// True when the tree holds no link and nothing newer than the cutoff.
fn all_old(path: &str, cutoff_ns: i64) -> bool {
    let info = match sys::lstat(path) { Some(i) => i, None => return false };
    if info.is_link() || info.mtime_ns > cutoff_ns { return false; }
    if info.is_dir() { for name in sys::list(path) { if !all_old(&sys::join(path, &name), cutoff_ns) { return false; } } }
    true
}

fn readable_dir(path: &str) -> bool {
    let argv: Vec<String> = vec!["/bin/ls".to_string(), path.to_string()];
    match sys::run(&argv, &sys::environment(), 20000) { Ok(r) => r.code == 0, Err(_) => false }
}

// ROOT CURRENT REFERENCE...: keeps the current tree, any tree a launcher, manifest or browser
// profile names, and any used in the last 30 days.
pub fn prune_runtimes(args: &Vec<String>) -> i32 {
    if args.len() < 2 { return 2; }
    let root = args[0].clone();
    if !sys::is_dir(&root) { return 0; }
    let mut protected: Vec<String> = vec![sys::resolve(&args[1])];
    let mut hidden = String::new();
    for i in 2..args.len() {
        let reference = args[i].clone();
        if reference.is_empty() { continue; }
        if sys::is_dir(&reference) {
            protected.push(tree_of(&reference, &root));
            if !readable_dir(&reference) && hidden.is_empty() { hidden = reference; }
            continue;
        }
        if sys::stat(&reference).is_none() {
            // Unreadable parents look like absence; only a real absence may be ignored.
            continue;
        }
        match sys::read_bytes(&sys::resolve(&reference), 33554432) {
            Ok(data) => {
                let text = String::from_utf8_lossy(&data).to_string();
                for found in named(&text, &root) { protected.push(tree_of(&found, &root)); }
            }
            Err(_) => { if hidden.is_empty() { hidden = reference; } }
        }
    }
    let now = sys::now_s();
    let cutoff = now - MONTH;
    let ledger_path = sys::join(&sys::parent(&root), "runtimes-last-used.json");
    let ledger = match sys::read_json(&ledger_path, 1048576) { Some(v) => v, None => json!({}) };
    let mut seen = json!({});
    let mut kept = 0;
    for name in sys::list(&root) {
        let path = sys::join(&root, &name);
        if sys::is_link(&path) || !sys::is_dir(&path) || !runtime_name(&name) { continue; }
        if protected.contains(&sys::resolve(&path)) { protocol::put(&mut seen, &name, json!(now)); continue; }
        if !hidden.is_empty() {
            protocol::put(&mut seen, &name, json!(now));
            kept += 1;
            continue;
        }
        let last = match ledger.get(name.as_str()) { Some(v) => match v.as_f64() { Some(f) => f, None => 0.0 }, None => 0.0 };
        if cutoff < last && last <= now { protocol::put(&mut seen, &name, json!(last)); continue; }
        if !all_old(&path, (cutoff as i64) * 1000000000) { continue; }
        sys::remove_tree(&path);
        sys::out_line(&format!("Pruned old runtime copy: {}", path));
    }
    if kept > 0 { sys::out_line(&format!("Kept {} other runtime copies: this terminal may not read {}, so a browser could still load one of them", kept, hidden)); }
    if let Err(e) = sys::atomic_text(&ledger_path, &seen.to_string(), 384) { sys::err_line(&format!("overseer-browser: could not record runtime use: {}", e)); }
    0
}

fn manifest_of(folder: &str) -> Option<Value> { sys::read_json(&sys::join(folder, "manifest.json"), 1048576) }

fn copy_tree(source: &str, destination: &str) -> bool {
    let argv: Vec<String> = vec!["/bin/cp".to_string(), "-R".to_string(), source.to_string(), destination.to_string()];
    match sys::run(&argv, &sys::environment(), 120000) { Ok(r) => r.code == 0, Err(_) => false }
}

fn loaded_folders(app_support: &str, source: &str) -> Result<Vec<String>, String> {
    let mut targets: Vec<String> = Vec::new();
    let home = sys::join(&sys::home(), "Library/Application Support");
    let mut hidden = String::new();
    let google = sys::join(&home, "Google");
    for browser in sys::list(&google) {
        if !browser.starts_with("Chrome") { continue; }
        let folder = sys::join(&google, &browser);
        if !readable_dir(&folder) { if hidden.is_empty() { hidden = folder; } continue; }
        for profile in sys::list(&folder) {
            for name in ["Secure Preferences", "Preferences"] {
                let file = sys::join(&folder, &format!("{}/{}", profile, name));
                if !sys::is_file(&file) { continue; }
                match sys::read_bytes(&file, 67108864) {
                    Ok(data) => {
                        let text = String::from_utf8_lossy(&data).to_string();
                        let value = match serde_json::from_str::<Value>(&text) { Ok(v) => v, Err(_) => continue };
                        let entry = value["extensions"]["settings"][protocol::EXTENSION_ID].clone();
                        let path = protocol::text(&entry, "path");
                        if protocol::int(&entry, "location") == Some(4) && !path.is_empty() {
                            let real = sys::resolve(&path);
                            if !targets.contains(&real) { targets.push(real); }
                        }
                    }
                    Err(_) => { if hidden.is_empty() { hidden = file; } }
                }
            }
        }
    }
    if !hidden.is_empty() && targets.is_empty() {
        if let Some(record) = sys::read_text(&sys::join(app_support, "loaded-extension"), 65536) {
            for line in record.lines() { if !line.is_empty() { targets.push(line.to_string()); } }
        }
        if targets.is_empty() {
            return Err(format!("macOS does not let this terminal read {}, so the folder Chrome loads is unknown. chrome://extensions shows it: Details, \"Loaded from\". Name it once: OVERSEER_BROWSER_LOADED_EXTENSION=\"<folder>\" overseer-browser refresh-extension", hidden));
        }
        sys::out_line(&format!("macOS does not let this terminal read {}; using the folder of the last refresh", hidden));
    }
    if targets.is_empty() { return Err(format!("no unpacked OverSeer Browser folder is loaded in Chrome; Load unpacked {} once", source)); }
    Ok(targets)
}

fn refresh(source: &str, app_support: &str, override_folder: &str) -> Result<(), String> {
    let new = match manifest_of(source) { Some(v) => v, None => return Err(format!("{} has no readable manifest.json", source)) };
    let targets = if !override_folder.is_empty() { vec![override_folder.to_string()] } else { loaded_folders(app_support, source)? };
    let mut refreshed: Vec<String> = Vec::new();
    for given in &targets {
        let target = sys::resolve(given);
        if target.starts_with(&format!("{}/", sys::resolve(&sys::join(app_support, "runtimes")))) {
            sys::out_line(&format!("Chrome loads the immutable runtime folder {}; Load unpacked {} instead", target, source));
            continue;
        }
        let current = match manifest_of(&target) { Some(v) => v, None => return Err(format!("{} has no readable manifest.json; not touching it", target)) };
        if protocol::text(&current, "key") != protocol::text(&new, "key") || protocol::text(&current, "name") != protocol::text(&new, "name") {
            return Err(format!("{} is not this extension (manifest key or name differs); not touching it", target));
        }
        refreshed.push(target.clone());
        let version = protocol::text(&new, "version");
        if protocol::text(&current, "version") == version {
            sys::out_line(&format!("{} already holds {}; if Chrome still reports an older version, click Reload on OverSeer Browser in chrome://extensions once", target, version));
            continue;
        }
        let staged = sys::join(&sys::parent(&target), &format!(".overseer-extension-{}", sys::random_hex(6)));
        if !copy_tree(source, &staged) { sys::remove_tree(&staged); return Err(format!("cannot copy the extension next to {}", target)); }
        sys::chmod(&staged, 448)?;
        let previous = sys::join(app_support, "rollback-extension-previous");
        sys::remove_tree(&previous);
        // Across file systems a rename fails, so copy and then remove.
        if sys::rename(&target, &previous).is_err() {
            if !copy_tree(&target, &previous) { sys::remove_tree(&staged); return Err(format!("cannot keep a copy of {}", target)); }
            sys::remove_tree(&target);
        }
        if let Err(e) = sys::rename(&staged, &target) { sys::remove_tree(&staged); return Err(e); }
        sys::out_line(&format!("Put extension {} (was {}) into the folder Chrome loads: {}", version, protocol::text(&current, "version"), target));
        sys::out_line(&format!("Previous copy kept at {}. Now click Reload on OverSeer Browser in chrome://extensions once.", previous));
    }
    if !refreshed.is_empty() { sys::atomic_text(&sys::join(app_support, "loaded-extension"), &format!("{}\n", refreshed.join("\n")), 384)?; }
    Ok(())
}

// Agent sessions or requests that a changed extension folder would disrupt.
fn busy(cli: &str) -> bool {
    let argv: Vec<String> = vec![cli.to_string(), "status".to_string(), "--raw-json".to_string()];
    let ran = match sys::run(&argv, &sys::environment(), 60000) { Ok(r) => r, Err(_) => return false };
    let value = match serde_json::from_str::<Value>(ran.out.trim()) { Ok(v) => v, Err(_) => return false };
    let extension = value["extension"].clone();
    let sessions = match extension["sessions"].as_array() { Some(a) => a.len() as i64, None => 0 };
    let inflight = match protocol::int(&extension["runtime"], "inflight_requests") { Some(n) => n, None => 0 };
    sessions + inflight > 0
}

// SOURCE APP_SUPPORT [LOADED [CLI]]
pub fn refresh_extension(args: &Vec<String>) -> i32 {
    if args.len() < 2 { return 2; }
    let loaded = if args.len() > 2 { args[2].clone() } else { String::new() };
    if args.len() > 3 && !args[3].is_empty() && busy(&args[3]) {
        sys::err_line("agent sessions or requests are active; refresh the extension when they finish");
        return 1;
    }
    match refresh(&args[0], &args[1], &loaded) {
        Ok(_) => 0,
        Err(e) => { sys::err_line(&e); 1 }
    }
}

#[test]
fn old_trees_are_pruned_and_named_ones_kept() {
    let base = sys::resolve(&sys::temp_root());
    let top = sys::join(&base, &format!("ob-prune-{}", sys::random_hex(6)));
    let root = sys::join(&top, "runtimes");
    for n in ["runtime-a", "runtime-b", "runtime-c"] { sys::mkdirs(&sys::join(&root, n)).unwrap(); sys::touch_epoch(&sys::join(&root, n)); }
    let launcher = sys::join(&top, "launcher");
    std::fs::write(&launcher, format!("exec {}/runtime-b/bin/x\n", root)).unwrap();
    assert_eq!(prune_runtimes(&vec![root.clone(), sys::join(&root, "runtime-c"), launcher]), 0);
    assert!(!sys::exists(&sys::join(&root, "runtime-a")));
    assert!(sys::exists(&sys::join(&root, "runtime-b")) && sys::exists(&sys::join(&root, "runtime-c")));
    sys::remove_tree(&top);
}
