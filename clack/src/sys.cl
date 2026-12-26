// Safe wrappers over c/sys.c.
extern "C" {
    #[axiom] fn ob_reason(n: i64) -> String;
    #[axiom] fn ob_uid() -> i64;
    #[axiom] fn ob_pid() -> i64;
    #[axiom] fn ob_ppid() -> i64;
    #[axiom] fn ob_isatty(fd: i64) -> i64;
    #[axiom] fn ob_init();
    #[axiom] fn ob_overwrite(path: &String, data: &Vec<u8>) -> i64;
    #[axiom] fn ob_random(n: i64) -> String;
    #[axiom] fn ob_nice();
    #[axiom] fn ob_now_ms() -> i64;
    #[axiom] fn ob_mono_ms() -> i64;
    #[axiom] fn ob_stamp() -> String;
    #[axiom] fn ob_parse_stamp(s: &String) -> i64;
    #[axiom] fn ob_info(path: &String, follow: i64, out: &mut Vec<i64>) -> i64;
    #[axiom] fn ob_unlink(path: &String) -> i64;
    #[axiom] fn ob_rmdir(path: &String) -> i64;
    #[axiom] fn ob_mkdir(path: &String, mode: i64) -> i64;
    #[axiom] fn ob_chmod(path: &String, mode: i64) -> i64;
    #[axiom] fn ob_rename(a: &String, b: &String) -> i64;
    #[axiom] fn ob_link(a: &String, b: &String) -> i64;
    #[axiom] fn ob_utime_epoch(path: &String) -> i64;
    #[axiom] fn ob_realpath(path: &String) -> String;
    #[axiom] fn ob_self_path() -> String;
    #[axiom] fn ob_list(path: &String) -> String;
    #[axiom] fn ob_write_new(path: &String, data: &Vec<u8>, mode: i64) -> i64;
    #[axiom] fn ob_read_file(path: &String, limit: i64, out: &mut Vec<u8>) -> i64;
    #[axiom] fn ob_read_at(path: &String, offset: i64, count: i64, out: &mut Vec<u8>) -> i64;
    #[axiom] fn ob_lock(path: &String, nonblock: i64) -> i64;
    #[axiom] fn ob_close(fd: i64);
    #[axiom] fn ob_shutdown(fd: i64);
    #[axiom] fn ob_read_exact(fd: i64, count: i64, out: &mut Vec<u8>) -> i64;
    #[axiom] fn ob_write_all(fd: i64, data: &Vec<u8>) -> i64;
    #[axiom] fn ob_spawn(argv: &String, env: &String, cwd: &String, log: &String) -> i64;
    #[axiom] fn ob_wait(pid: i64, timeout_ms: i64) -> i64;
    #[axiom] fn ob_kill(pid: i64, sig: i64) -> i64;
    #[axiom] fn ob_exec_detached(argv: &String, env: &String, cwd: &String, log: &String, pidfile: &String);
    #[axiom] fn ob_coalition(pid: i64) -> i64;
    #[axiom] fn ob_start_time(pid: i64) -> i64;
}

pub const ENOENT: i64 = -2;
pub const ESRCH: i64 = -3;
pub const EPERM: i64 = -1;

pub fn reason(n: i64) -> String { unsafe { ob_reason(n) } }
pub fn uid() -> i64 { unsafe { ob_uid() } }
pub fn pid() -> i64 { unsafe { ob_pid() } }
pub fn ppid() -> i64 { unsafe { ob_ppid() } }
pub fn isatty(fd: i64) -> bool { unsafe { ob_isatty(fd) == 1 } }
pub fn init() { unsafe { ob_init() } }
pub fn lower_priority() { unsafe { ob_nice() } }
pub fn now_ms() -> i64 { unsafe { ob_now_ms() } }
pub fn now_s() -> f64 { now_ms() as f64 / 1000.0 }
pub fn mono_ms() -> i64 { unsafe { ob_mono_ms() } }
pub fn stamp() -> String { unsafe { ob_stamp() } }
pub fn parse_stamp(s: &str) -> i64 { let v = s.to_string(); unsafe { ob_parse_stamp(&v) } }
pub fn sleep_ms(ms: i64) { if ms > 0 { std::time::sleep_ms(ms); } }

#[derive(Clone)]
pub struct Info { pub kind: i64, pub mode: i64, pub uid: i64, pub size: i64, pub dev: i64, pub ino: i64, pub mtime_ns: i64, pub ctime_ns: i64, pub links: i64 }

impl Info {
    pub fn is_file(&self) -> bool { self.kind == 1 }
    pub fn is_dir(&self) -> bool { self.kind == 2 }
    pub fn is_socket(&self) -> bool { self.kind == 3 }
    pub fn is_link(&self) -> bool { self.kind == 4 }
    pub fn mine(&self) -> bool { self.uid == uid() }
    // Owned by this user with no access for anyone else.
    pub fn private(&self) -> bool { self.uid == uid() && self.mode % 64 == 0 }
}

fn info(path: &str, follow: i64) -> Option<Info> {
    let p = path.to_string();
    let mut v: Vec<i64> = Vec::new();
    let rc = unsafe { ob_info(&p, follow, &mut v) };
    if rc != 0 { return None; }
    Some(Info { kind: v[0], mode: v[1], uid: v[2], size: v[3], dev: v[4], ino: v[5], mtime_ns: v[6], ctime_ns: v[7], links: v[8] })
}
pub fn stat(path: &str) -> Option<Info> { info(path, 1) }
pub fn lstat(path: &str) -> Option<Info> { info(path, 0) }
pub fn exists(path: &str) -> bool { stat(path).is_some() }
pub fn is_file(path: &str) -> bool { match stat(path) { Some(i) => i.is_file(), None => false } }
pub fn is_dir(path: &str) -> bool { match stat(path) { Some(i) => i.is_dir(), None => false } }
pub fn is_link(path: &str) -> bool { match lstat(path) { Some(i) => i.is_link(), None => false } }

fn check(rc: i64, what: &str, path: &str) -> Result<(), String> {
    if rc < 0 { Err(format!("cannot {} {}: {}", what, path, reason(rc))) } else { Ok(()) }
}
pub fn unlink(path: &str) -> bool { let p = path.to_string(); unsafe { ob_unlink(&p) == 0 } }
pub fn rmdir(path: &str) -> bool { let p = path.to_string(); unsafe { ob_rmdir(&p) == 0 } }
pub fn chmod(path: &str, mode: i64) -> Result<(), String> { let p = path.to_string(); check(unsafe { ob_chmod(&p, mode) }, "set permissions of", path) }
pub fn rename(a: &str, b: &str) -> Result<(), String> { let x = a.to_string(); let y = b.to_string(); check(unsafe { ob_rename(&x, &y) }, "rename to", b) }
pub fn hard_link(a: &str, b: &str) -> Result<(), String> { let x = a.to_string(); let y = b.to_string(); check(unsafe { ob_link(&x, &y) }, "create", b) }
pub fn touch_epoch(path: &str) { let p = path.to_string(); unsafe { ob_utime_epoch(&p); } }
pub fn realpath(path: &str) -> String { let p = path.to_string(); unsafe { ob_realpath(&p) } }
pub fn self_path() -> String { unsafe { ob_self_path() } }

pub fn parent(path: &str) -> String {
    match path.rfind('/') { Some(0) => "/".to_string(), Some(i) => path[..i].to_string(), None => ".".to_string() }
}
pub fn base(path: &str) -> String {
    match path.rfind('/') { Some(i) => path[i + 1..].to_string(), None => path.to_string() }
}
pub fn join(a: &str, b: &str) -> String { if a.ends_with("/") { format!("{}{}", a, b) } else { format!("{}/{}", a, b) } }

// The resolved form of a path whose last parts may not exist yet.
pub fn resolve(path: &str) -> String {
    let full = absolute(path);
    let found = realpath(&full);
    if !found.is_empty() { return found; }
    if full == "/" { return full; }
    let up = resolve(&parent(&full));
    join(&up, &base(&full))
}
pub fn cwd() -> String { match std::env::current_dir() { Ok(p) => p.display().to_string(), Err(_) => ".".to_string() } }
pub fn absolute(path: &str) -> String {
    let p = expand(path);
    let mut full = if p.starts_with("/") { p } else { join(&cwd(), &p) };
    while full.len() > 1 && full.ends_with("/") { full = full[..full.len() - 1].to_string(); }
    full
}
pub fn expand(path: &str) -> String {
    if path == "~" { return home(); }
    if path.starts_with("~/") { return join(&home(), &path[2..]); }
    path.to_string()
}

pub fn env(name: &str) -> String { match std::env::var(name) { Ok(v) => v, Err(_) => String::new() } }
pub fn has_env(name: &str) -> bool { match std::env::var(name) { Ok(_) => true, Err(_) => false } }
pub fn env_or(name: &str, fallback: &str) -> String { let v = env(name); if v.is_empty() { fallback.to_string() } else { v } }
pub fn home() -> String { env_or("HOME", "/") }
pub fn temp_root() -> String {
    let t = env_or("TMPDIR", "/tmp");
    let r = realpath(&t);
    if r.is_empty() { t } else { r }
}
pub fn is_macos() -> bool { cfg!(target_os = "macos") }

pub fn list(path: &str) -> Vec<String> {
    let p = path.to_string();
    let all = unsafe { ob_list(&p) };
    let mut out: Vec<String> = Vec::new();
    if all.is_empty() { return out; }
    for part in all.split("/") { out.push(part.to_string()); }
    out.sort();
    out
}

pub fn mkdir(path: &str, mode: i64) -> i64 { let p = path.to_string(); unsafe { ob_mkdir(&p, mode) } }
pub fn mkdirs(path: &str) -> Result<(), String> {
    if is_dir(path) { return Ok(()); }
    let up = parent(path);
    if up != path && up != "." { mkdirs(&up)?; }
    let rc = mkdir(path, 448);
    if rc < 0 && !is_dir(path) { return Err(format!("cannot create folder {}: {}", path, reason(rc))); }
    Ok(())
}

pub fn remove_tree(path: &str) {
    match lstat(path) {
        Some(i) => {
            if i.is_dir() {
                for name in list(path) { remove_tree(&join(path, &name)); }
                rmdir(path);
            } else {
                unlink(path);
            }
        }
        None => {}
    }
}

pub fn random_hex(bytes: i64) -> String { unsafe { ob_random(bytes) } }

// Writes a new file next to `path` and renames it into place.
pub fn atomic_write(path: &str, data: &Vec<u8>, mode: i64) -> Result<(), String> {
    let temporary = join(&parent(path), &format!(".{}.{}", base(path), random_hex(6)));
    let p = temporary.clone();
    let rc = unsafe { ob_write_new(&p, data, mode) };
    if rc < 0 { unlink(&temporary); return Err(format!("cannot write {}: {}", path, reason(rc))); }
    match rename(&temporary, path) {
        Ok(_) => Ok(()),
        Err(e) => { unlink(&temporary); Err(e) }
    }
}
pub fn atomic_text(path: &str, text: &str, mode: i64) -> Result<(), String> { atomic_write(path, &text.as_bytes().to_vec(), mode) }
pub fn write_new(path: &str, data: &Vec<u8>, mode: i64) -> Result<(), String> {
    let p = path.to_string();
    check(unsafe { ob_write_new(&p, data, mode) }, "create", path)
}
pub fn read_bytes(path: &str, limit: i64) -> Result<Vec<u8>, String> {
    let p = path.to_string();
    let mut out: Vec<u8> = Vec::new();
    let rc = unsafe { ob_read_file(&p, limit, &mut out) };
    if rc < 0 { return Err(format!("cannot read {}: {}", path, reason(rc))); }
    if out.len() as i64 > limit { return Err(format!("{} exceeds its size limit", path)); }
    Ok(out)
}
pub fn read_at(path: &str, offset: i64, count: i64) -> Result<Vec<u8>, String> {
    let p = path.to_string();
    let mut out: Vec<u8> = Vec::new();
    let rc = unsafe { ob_read_at(&p, offset, count, &mut out) };
    if rc < 0 { return Err(format!("cannot read {}: {}", path, reason(rc))); }
    Ok(out)
}
pub fn text_of(data: &Vec<u8>) -> Option<String> {
    match String::from_utf8(data.clone()) { Ok(s) => Some(s), Err(_) => None }
}
pub fn read_text(path: &str, limit: i64) -> Option<String> {
    match read_bytes(path, limit) { Ok(d) => text_of(&d), Err(_) => None }
}
pub fn read_json(path: &str, limit: i64) -> Option<serde_json::Value> {
    let text = read_text(path, limit)?;
    match serde_json::from_str::<serde_json::Value>(&text) { Ok(v) => Some(v), Err(_) => None }
}

// An exclusive lock held until `unlock`.
pub fn lock(path: &str, nonblock: bool) -> Result<i64, String> {
    let p = path.to_string();
    let n: i64 = if nonblock { 1 } else { 0 };
    let fd = unsafe { ob_lock(&p, n) };
    if fd < 0 { Err(format!("cannot lock {}: {}", path, reason(fd))) } else { Ok(fd) }
}
pub fn unlock(fd: i64) { unsafe { ob_close(fd) } }
pub fn shutdown(fd: i64) { unsafe { ob_shutdown(fd) } }

// 1 complete, 0 clean end, -1 truncated.
pub fn read_exact(fd: i64, count: i64, out: &mut Vec<u8>) -> i64 { unsafe { ob_read_exact(fd, count, out) } }
pub fn write_fd(fd: i64, data: &Vec<u8>) -> bool { unsafe { ob_write_all(fd, data) == 0 } }
pub fn out_line(text: &str) -> bool {
    let line = format!("{}\n", text);
    write_fd(1, &line.as_bytes().to_vec())
}
pub fn err_line(text: &str) {
    let line = format!("{}\n", text);
    write_fd(2, &line.as_bytes().to_vec());
}

fn packed(items: &Vec<String>) -> String {
    let mut out = String::new();
    for item in items { out.push_str(item); out.push('\0'); }
    out
}
pub fn env_list(pairs: &Vec<(String, String)>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for p in pairs { out.push(format!("{}={}", p.0, p.1)); }
    out
}
pub fn environment() -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for (k, v) in std::env::vars() { out.push((k, v)); }
    out
}
pub fn with_env(pairs: &Vec<(String, String)>, key: &str, value: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for p in pairs { if p.0 != key { out.push((p.0.clone(), p.1.clone())); } }
    out.push((key.to_string(), value.to_string()));
    out
}
pub fn which(name: &str, path_var: &str) -> Option<String> {
    if name.contains("/") { return Some(name.to_string()); }
    for dir in path_var.split(":") {
        if dir.is_empty() { continue; }
        let p = join(dir, name);
        match stat(&p) {
            Some(i) => { if i.is_file() && i.mode % 128 >= 64 { return Some(p); } }
            None => {}
        }
    }
    None
}
pub fn spawn(argv: &Vec<String>, env: &Vec<(String, String)>, cwd: &str, log: &str) -> Result<i64, String> {
    let a = packed(argv);
    let e = packed(&env_list(env));
    let c = cwd.to_string();
    let l = log.to_string();
    let n = unsafe { ob_spawn(&a, &e, &c, &l) };
    if n < 0 { Err(format!("cannot start {}: {}", argv[0], reason(n))) } else { Ok(n) }
}
pub fn exec_detached(argv: &Vec<String>, env: &Vec<String>, cwd: &str, log: &str, pidfile: &str) {
    let a = packed(argv);
    let e = packed(env);
    let c = cwd.to_string();
    let l = log.to_string();
    let p = pidfile.to_string();
    unsafe { ob_exec_detached(&a, &e, &c, &l, &p) }
}
// The exit code, -1000 when the time is up.
pub fn wait(child: i64, timeout_ms: i64) -> i64 { unsafe { ob_wait(child, timeout_ms) } }
pub fn kill(target: i64, sig: i64) -> i64 { unsafe { ob_kill(target, sig) } }
pub fn pid_exists(target: i64) -> bool {
    if target <= 1 { return false; }
    let rc = kill(target, 0);
    rc == 0 || rc == EPERM
}
pub fn coalition(target: i64) -> i64 { unsafe { ob_coalition(target) } }
pub fn start_time(target: i64) -> i64 { unsafe { ob_start_time(target) } }

pub struct Ran { pub code: i64, pub out: String }

// Runs a program to its end with a time limit; output is bounded to 1 MiB.
pub fn run(argv: &Vec<String>, env: &Vec<(String, String)>, timeout_ms: i64) -> Result<Ran, String> {
    let capture = join(&temp_root(), &format!("overseer-run-{}-{}", pid(), random_hex(8)));
    write_new(&capture, &Vec::new(), 384)?;
    let child = match spawn(argv, env, "", &capture) {
        Ok(c) => c,
        Err(e) => { unlink(&capture); return Err(e); }
    };
    let code = wait(child, timeout_ms);
    if code == -1000 {
        kill(child, 9);
        wait(child, 2000);
        unlink(&capture);
        return Err(format!("{} did not finish in time", argv[0]));
    }
    let out = match read_bytes(&capture, 4194304) {
        Ok(d) => String::from_utf8_lossy(&d).to_string(),
        Err(_) => String::new(),
    };
    unlink(&capture);
    Ok(Ran { code: code, out: out })
}

pub fn overwrite(path: &str, data: &Vec<u8>) -> bool { let p = path.to_string(); unsafe { ob_overwrite(&p, data) == 0 } }
