// Runtime directory, token, native manifest and the explicit operator-relay selection.
use serde_json::{json, Value};
use crate::sys;
use crate::protocol;

#[derive(Clone)]
pub struct Paths { pub root: String, pub socket: String, pub token: String }

pub fn paths_in(root: &str) -> Paths {
    Paths { root: root.to_string(), socket: sys::join(root, "overseer-browser.sock"), token: sys::join(root, "token") }
}

pub fn discover() -> Paths {
    let over = sys::env("OVERSEER_BROWSER_RUNTIME").trim().to_string();
    let root = if !over.is_empty() {
        sys::absolute(&over)
    } else if sys::is_macos() {
        sys::join(&sys::home(), "Library/Application Support/OverSeer/browser")
    } else {
        sys::join(&sys::env_or("XDG_RUNTIME_DIR", &sys::join(&sys::home(), ".config")), "overseer-browser")
    };
    paths_in(&root)
}

pub fn socket_limit() -> usize { if sys::is_macos() { 103 } else { 107 } }

pub fn ensure_private_directory(path: &str) -> Result<(), String> {
    if sys::is_link(path) { return Err("runtime directory must not be a symlink".to_string()); }
    sys::mkdirs(path)?;
    sys::chmod(path, 448)?;
    match sys::stat(path) {
        Some(i) => {
            if !i.is_dir() || !i.mine() { return Err("runtime directory is not owned by the current user".to_string()); }
            if !i.private() { return Err("runtime directory is accessible by another user".to_string()); }
            Ok(())
        }
        None => Err(format!("runtime directory is unavailable: {}", path)),
    }
}

pub fn is_private_file(path: &str) -> bool {
    match sys::lstat(path) { Some(i) => i.is_file() && i.private(), None => false }
}

pub fn ensure_token(paths: &Paths) -> Result<String, String> {
    ensure_private_directory(&paths.root)?;
    if sys::is_link(&paths.token) { return Err("token path must not be a symlink".to_string()); }
    if sys::exists(&paths.token) {
        if !is_private_file(&paths.token) { return Err("token file permissions are too broad".to_string()); }
        if let Some(t) = sys::read_text(&paths.token, 4096) {
            let t = t.trim().to_string();
            if !t.is_empty() { return Ok(t); }
        }
    }
    let token = sys::random_hex(32);
    sys::atomic_text(&paths.token, &format!("{}\n", token), 384)?;
    Ok(token)
}

// Removes only a stale socket of this user, never any other file.
pub fn prepare_socket(paths: &Paths) -> Result<(), String> {
    let limit = socket_limit();
    if paths.socket.len() > limit {
        return Err(format!("runtime socket path exceeds {} bytes; set OVERSEER_BROWSER_RUNTIME to a shorter private directory for both the CLI and native host", limit));
    }
    ensure_private_directory(&paths.root)?;
    let info = match sys::lstat(&paths.socket) { Some(i) => i, None => return Ok(()) };
    if !info.is_socket() { return Err("runtime socket path is not a socket".to_string()); }
    if !info.mine() { return Err("runtime socket is not owned by the current user".to_string()); }
    match unixsocket::connect(&paths.socket, 100) {
        Ok(fd) => { unixsocket::close(fd); Err("browser host is already running".to_string()) }
        Err(_) => { sys::unlink(&paths.socket); Ok(()) }
    }
}

pub fn native_manifest(host_path: &str) -> Value {
    json!({
        "name": protocol::NATIVE_HOST_NAME,
        "description": "Private local OverSeer Browser native host",
        "path": host_path,
        "type": "stdio",
        "allowed_origins": [format!("chrome-extension://{}/", protocol::EXTENSION_ID)]
    })
}

pub fn write_manifest(path: &str, host_path: &str) -> Result<(), String> {
    sys::mkdirs(&sys::parent(path))?;
    let text = format!("{}\n", serde_json::to_string_pretty(&native_manifest(host_path)).unwrap());
    sys::atomic_text(path, &text, 384)
}

pub struct Relay { pub paths: Paths, pub token: String }

pub fn descriptor_path() -> String {
    let over = sys::env("OVERSEER_BROWSER_CONNECTION").trim().to_string();
    if !over.is_empty() { sys::absolute(&over) } else { sys::join(&sys::home(), ".config/overseer-browser/active-connection.json") }
}

pub fn private_entry(path: &str, kind: &str) -> Result<sys::Info, String> {
    let info = match sys::lstat(path) { Some(i) => i, None => return Err(format!("selected relay {} is unavailable: {}", kind, path)) };
    if info.is_link() || !info.mine() { return Err(format!("selected relay {} must be owned by this user and not a symlink", kind)); }
    if info.mode % 64 != 0 { return Err(format!("selected relay {} must be private (0700 directory / 0600 file)", kind)); }
    Ok(info)
}

pub fn read_private(path: &str, limit: i64, kind: &str) -> Result<Vec<u8>, String> {
    let info = private_entry(path, kind)?;
    if !info.is_file() { return Err(format!("selected relay {} must be a regular file", kind)); }
    match sys::read_bytes(path, limit) {
        Ok(d) => Ok(d),
        Err(_) => Err(format!("selected relay {} could not be read or exceeds its size limit", kind)),
    }
}

pub fn trimmed_token(data: &Vec<u8>) -> Result<String, String> {
    match sys::text_of(data) {
        Some(t) => Ok(t.trim().to_string()),
        None => Err("selected relay token has invalid encoding".to_string()),
    }
}

// A descriptor selects a connection, never a session: ownership checks still apply to every command.
pub fn find_active() -> Result<Option<Relay>, String> {
    if !sys::env("OVERSEER_BROWSER_RUNTIME").trim().to_string().is_empty() { return Ok(None); }
    let selection = sys::env("OVERSEER_BROWSER_CONNECTION").trim().to_string();
    if selection == "managed" { return Ok(None); }
    let path = descriptor_path();
    if selection.is_empty() && sys::lstat(&path).is_none() { return Ok(None); }
    if !private_entry(&sys::parent(&path), "descriptor directory")?.is_dir() {
        return Err("selected relay descriptor parent must be a directory".to_string());
    }
    let data = read_private(&path, 8192, "descriptor")?;
    let bad = "selected relay descriptor is not valid JSON".to_string();
    let text = match sys::text_of(&data) { Some(t) => t, None => return Err(bad) };
    let payload = match serde_json::from_str::<Value>(&text) { Ok(v) => v, Err(_) => return Err(bad) };
    if protocol::int(&payload, "version") != Some(1) || protocol::text(&payload, "mode") != "operator-relay" {
        return Err("selected relay descriptor requires version 1 and mode operator-relay".to_string());
    }
    let root = protocol::text(&payload, "runtime_root");
    if !root.starts_with("/") { return Err("selected relay runtime_root must be an absolute path".to_string()); }
    if sys::realpath(&root) != root || !private_entry(&root, "runtime directory")?.is_dir() {
        return Err("selected relay runtime directory must be canonical and not a symlink".to_string());
    }
    let paths = paths_in(&root);
    if !private_entry(&paths.socket, "socket")?.is_socket() { return Err("selected relay socket must be a Unix socket".to_string()); }
    let token = trimmed_token(&read_private(&paths.token, 4096, "token")?)?;
    if token.is_empty() || std::crypto::sha256::str(&token) != protocol::text(&payload, "token_sha256") {
        return Err("selected relay token identity changed; select the connection again".to_string());
    }
    Ok(Some(Relay { paths: paths, token: token }))
}

// Records an already verified relay, keeping the previous descriptor as a backup.
pub fn save_descriptor(root: &str, token: &str) -> Result<String, String> {
    let directory = sys::join(&sys::home(), ".config/overseer-browser");
    sys::mkdirs(&directory)?;
    if !private_entry(&directory, "descriptor directory")?.is_dir() { return Err("descriptor directory is not a directory".to_string()); }
    let destination = sys::join(&directory, "active-connection.json");
    if sys::lstat(&destination).is_some() {
        let previous = read_private(&destination, 8192, "descriptor")?;
        let backup = sys::join(&directory, &format!("active-connection.backup-{}.json", sys::now_ms()));
        sys::write_new(&backup, &previous, 384)?;
    }
    let payload = json!({"version": 1, "mode": "operator-relay", "runtime_root": root, "token_sha256": std::crypto::sha256::str(token)});
    sys::atomic_text(&destination, &format!("{}\n", payload.to_string()), 384)?;
    Ok(destination)
}

#[test]
fn token_is_private_and_stable() {
    let root = sys::join(&sys::temp_root(), &format!("ob-rt-{}", sys::random_hex(6)));
    let paths = paths_in(&root);
    let first = ensure_token(&paths).unwrap();
    assert_eq!(first.len(), 64);
    assert_eq!(ensure_token(&paths).unwrap(), first);
    assert!(is_private_file(&paths.token));
    sys::chmod(&paths.token, 420).unwrap();
    assert!(ensure_token(&paths).is_err());
    sys::unlink(&paths.token);
    sys::write_new(&paths.socket, &Vec::new(), 384).unwrap();
    assert!(prepare_socket(&paths).is_err());
    sys::remove_tree(&root);
}

#[test]
fn manifest_names_the_extension() {
    let m = native_manifest("/x/host");
    assert_eq!(m["allowed_origins"][0].as_str(), Some("chrome-extension://iabfdeokmilpklblkgccpjlekchfjcno/"));
    assert_eq!(m["path"].as_str(), Some("/x/host"));
}
