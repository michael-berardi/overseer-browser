// End to end: the built binary as native host and CLI, with this test standing in for the extension.
// Runs when OVERSEER_BROWSER_TEST_BIN names a built binary (see ../scripts/test.sh).
use serde_json::{json, Value};
use std::process::{Command, Stdio};
use std::io::{Read, Write};
use crate::sys;
use crate::protocol;

const ORIGIN: &str = "chrome-extension://iabfdeokmilpklblkgccpjlekchfjcno/";

fn read_message(out: &mut std::process::ChildStdout) -> Value {
    let mut header: Vec<u8> = vec![0u8; 4];
    out.read_exact(&mut header).unwrap();
    let size = protocol::frame_length(&header, true).unwrap() as usize;
    let mut payload: Vec<u8> = vec![0u8; size];
    out.read_exact(&mut payload).unwrap();
    protocol::decode_payload(&payload).unwrap()
}

fn write_message(input: &mut std::process::ChildStdin, message: &Value) {
    input.write_all(&protocol::encode_frame(message, true).unwrap()).unwrap();
    input.flush().unwrap();
}

fn cli(bin: &str, home: &str, line: &str) -> (i64, String) {
    let args: Vec<String> = line.split(" ").map(|s| s.to_string()).collect();
    let out = Command::new(bin).args(&args)
        .env("HOME", home).env("OVERSEER_BROWSER_RUNTIME", sys::join(home, "rt")).env("OVERSEER_BROWSER_NO_UPDATE_CHECK", "1")
        .env("OVERSEER_BROWSER_SESSION", "e2e").env("OVERSEER_BROWSER_CACHE_DIR", sys::join(home, "cache"))
        .output().unwrap();
    (out.status.code().unwrap_or(-1) as i64, String::from_utf8_lossy(&out.stdout).to_string())
}

fn cli_in_background(bin: String, home: String, line: String) -> std::thread::JoinHandle<(i64, String)> {
    std::thread::spawn(move || cli(&bin, &home, &line))
}

fn parsed(text: &str) -> Value { serde_json::from_str::<Value>(text.trim()).unwrap() }

// Answers the capability probe and then the request itself.
fn answer(input: &mut std::process::ChildStdin, output: &mut std::process::ChildStdout, result: Value) -> Value {
    let probe = read_message(output);
    assert_eq!(protocol::text(&probe, "command"), "health.status");
    assert!(!protocol::has(&probe, "token"));
    write_message(input, &json!({"version": 1, "kind": "response", "request_id": probe["request_id"], "ok": true, "result": {"multi_session": true, "session_key": "e2e"}}));
    let request = read_message(output);
    write_message(input, &json!({"version": 1, "kind": "response", "request_id": request["request_id"], "ok": true, "result": result}));
    request
}

#[test]
fn host_and_cli_end_to_end() {
    let bin = sys::env("OVERSEER_BROWSER_TEST_BIN");
    if bin.is_empty() { return; }
    let home = sys::join("/tmp", &format!("ob-e2e-{}", sys::random_hex(5)));
    let runtime = sys::join(&home, "rt/agent-v1");
    sys::mkdirs(&runtime).unwrap();

    let refused = Command::new(&bin).args(["chrome-extension://other/"]).env("OVERSEER_BROWSER_RUNTIME", &runtime).output().unwrap();
    assert!(!refused.status.success() && refused.stdout.is_empty());
    let unmanaged = Command::new(&bin).args(["host", ORIGIN]).env("OVERSEER_BROWSER_RUNTIME", &runtime).output().unwrap();
    assert!(String::from_utf8_lossy(&unmanaged.stderr).contains("dedicated agent Chrome"));

    let mut host = Command::new(&bin).args([ORIGIN, "--timeout", "2"])
        .env("HOME", &home).env("OVERSEER_BROWSER_RUNTIME", &runtime).env("OVERSEER_BROWSER_ISOLATED_PROFILE", sys::join(&runtime, "profile"))
        .env("OVERSEER_BROWSER_CACHE_DIR", sys::join(&home, "cache")).env("OVERSEER_BROWSER_NO_UPDATE_CHECK", "1")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut input = host.stdin.take().unwrap();
    let mut output = host.stdout.take().unwrap();
    write_message(&mut input, &json!({"version": 1, "kind": "hello", "capabilities": ["multi_session"]}));
    let ack = read_message(&mut output);
    assert_eq!(protocol::text(&ack, "kind"), "handshake_ack");
    assert_eq!(protocol::text(&ack, "host_version"), crate::host::HOST_VERSION);

    let socket = sys::join(&runtime, "overseer-browser.sock");
    assert_eq!(sys::lstat(&socket).unwrap().mode, 384);
    assert_eq!(sys::lstat(&sys::join(&runtime, "token")).unwrap().mode, 384);
    assert_eq!(sys::lstat(&runtime).unwrap().mode, 448);

    // A second host refuses to take over the socket.
    let second = Command::new(&bin).args(["host", ORIGIN, "--operator-relay"]).env("OVERSEER_BROWSER_RUNTIME", &runtime).output().unwrap();
    assert!(String::from_utf8_lossy(&second.stderr).contains("already running"));

    // A scoped command: probe, request, response.
    let call = cli_in_background(bin.clone(), home.clone(), "click osr-7".to_string());
    let request = answer(&mut input, &mut output, json!({"clicked": true}));
    assert_eq!(protocol::text(&request, "command"), "click");
    assert_eq!(protocol::text(&request, "session_key"), "e2e");
    assert_eq!(protocol::text(&request["params"], "ref"), "osr-7");
    let done = call.join().unwrap();
    assert_eq!(done.0, 0);
    assert_eq!(parsed(&done.1)["result"]["clicked"].as_bool(), Some(true));

    // Screenshot bytes are checked, written privately and registered for cleanup.
    let shot = sys::join(&home, "shot.png");
    let call = cli_in_background(bin.clone(), home.clone(), format!("screenshot {}", shot));
    let png: Vec<u8> = vec![137, 80, 78, 71, 13, 10, 26, 10, 0];
    let request = answer(&mut input, &mut output, json!({"format": "png", "data": std::encoding::base64::encode(&png), "bytes": 9}));
    assert_eq!(protocol::text(&request, "command"), "screenshot.visible");
    let done = call.join().unwrap();
    assert_eq!(done.0, 0);
    assert!(parsed(&done.1)["result"]["expires_unix"].as_f64().unwrap() > 0.0);
    assert_eq!(sys::lstat(&shot).unwrap().size, 9);
    assert_eq!(sys::lstat(&shot).unwrap().mode, 384);

    // Upload is one ordered chunked transaction.
    let file = sys::join(&home, "note.txt");
    std::fs::write(&file, "hello").unwrap();
    let call = cli_in_background(bin.clone(), home.clone(), format!("upload osr-1 {}", file));
    let request = answer(&mut input, &mut output, json!({"complete": true}));
    assert_eq!(protocol::text(&request["params"], "chunk"), "aGVsbG8=");
    assert_eq!(protocol::text(&request["params"], "mime_type"), "text/plain");
    assert_eq!(call.join().unwrap().0, 0);

    // An unanswered request times out in the host and is cancelled in the extension.
    let call = cli_in_background(bin.clone(), home.clone(), "reload".to_string());
    let probe = read_message(&mut output);
    write_message(&mut input, &json!({"version": 1, "kind": "response", "request_id": probe["request_id"], "ok": true, "result": {"multi_session": true, "session_key": "e2e"}}));
    let request = read_message(&mut output);
    let cancel = read_message(&mut output);
    assert_eq!(protocol::text(&cancel, "command"), "cancel");
    assert_eq!(protocol::text(&cancel["params"], "request_id"), protocol::text(&request, "request_id"));
    let done = call.join().unwrap();
    assert_eq!(done.0, 1);
    assert_eq!(protocol::text(&parsed(&done.1)["error"], "code"), "timeout");

    // The popup's update query is answered from local state, and bad messages by an error frame.
    write_message(&mut input, &json!({"version": 1, "kind": "update_check", "request_id": "u1"}));
    let status = read_message(&mut output);
    assert_eq!(protocol::text(&status, "kind"), "update_status");
    assert_eq!(status["result"]["checks"].as_bool(), Some(false));
    write_message(&mut input, &json!({"version": 1, "kind": "nope"}));
    assert_eq!(protocol::text(&read_message(&mut output), "kind"), "error");

    let health = cli(&bin, &home, "health");
    assert_eq!(parsed(&health.1)["socket"]["ok"].as_bool(), Some(true));
    assert_eq!(parsed(&health.1)["token"]["ok"].as_bool(), Some(true));

    drop(input);
    assert!(host.wait().unwrap().success());
    assert!(!sys::exists(&socket));
    let log = sys::read_text(&sys::join(&runtime, "host.log"), 65536).unwrap();
    assert!(log.contains("start") && log.contains("stopped: browser closed"));
    let gone = cli(&bin, &home, "click osr-1 --timeout 0.3");
    assert!(gone.0 == 1 && gone.1.contains("\"ok\":false"));
    let usage = cli(&bin, &home, "click");
    assert!(usage.0 == 1 && usage.1.contains("\"code\":\"usage\""));
    let unknown = cli(&bin, &home, "snapshot --nope");
    assert_eq!(unknown.0, 2);
    assert!(cli(&bin, &home, "--version").1.contains(crate::cli::CLI_VERSION));
    sys::remove_tree(&home);
}

// The managed lane with a stand-in browser: supervisor, per-profile native manifest, launcher,
// refusal of an extension without multi-session support, and cleanup of the instance it started.
#[test]
fn isolated_lifecycle_with_a_stand_in_browser() {
    let bin = sys::env("OVERSEER_BROWSER_TEST_BIN");
    if bin.is_empty() { return; }
    let home = sys::join("/tmp", &format!("ob-iso-{}", sys::random_hex(5)));
    let extension = sys::join(&home, "ext");
    sys::mkdirs(&extension).unwrap();
    std::fs::write(sys::join(&extension, "manifest.json"), "{\"manifest_version\":3,\"version\":\"9.9.9\"}").unwrap();
    let chrome = sys::join(&home, "chrome");
    let script = "#!/bin/sh\n# Stand-in browser and extension: answers the capability probe without multi-session support.\n[ \"$1\" = --version ] && { echo Stand-in 1; exit 0; }\nfor a in \"$@\"; do case \"$a\" in --user-data-dir=*) p=\"${a#*=}\";; esac; done\nd=\"$p/..\"\nrm -f \"$d/in\" \"$d/out\"; mkfifo \"$d/in\" \"$d/out\"\n\"$d/overseer-browser-native-host\" 'ORIGIN' <\"$d/in\" >\"$d/out\" &\nexec 3>\"$d/in\" 4<\"$d/out\"\nwhile :; do\n  dd bs=1 count=4 <&4 >\"$d/frame\" 2>/dev/null 3>&-\n  set -- $(od -An -tu1 \"$d/frame\")\n  [ $# = 4 ] || break\n  dd bs=1 count=$(($1 + $2 * 256)) <&4 >\"$d/frame\" 2>/dev/null 3>&-\n  body=$(cat \"$d/frame\" 3>&-)\n  id=$(sed -n 's/.*\"request_id\":\"\\([^\"]*\\)\".*/\\1/p' \"$d/frame\" 3>&-)\n  case \"$body\" in *health.status*)\n    r=\"{\\\"version\\\":1,\\\"kind\\\":\\\"response\\\",\\\"request_id\\\":\\\"$id\\\",\\\"ok\\\":true,\\\"result\\\":{}}\"\n    printf \"\\\\$(printf %o ${#r})\\\\000\\\\000\\\\000%s\" \"$r\" >&3;;\n  esac\ndone\n".replace("ORIGIN", ORIGIN);
    std::fs::write(&chrome, &script).unwrap();
    sys::chmod(&chrome, 448).unwrap();
    for mode in ["direct", ""] {
        if mode.is_empty() && !sys::is_macos() { continue; }
        let out = Command::new(&bin).args(["sessions", "start", "iso", "--session", "iso", "--timeout", "8"])
            .env("HOME", &home).env("OVERSEER_BROWSER_RUNTIME", sys::join(&home, "rt")).env("OVERSEER_BROWSER_COALITION", mode)
            .env("OVERSEER_BROWSER_CHROME", &chrome).env("OVERSEER_BROWSER_EXTENSION", &extension).env("OVERSEER_BROWSER_NO_UPDATE_CHECK", "1")
            .output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        let value = parsed(&text);
        assert_eq!(protocol::text(&value["error"], "code"), "extension_upgrade_required", "{}", text);
        assert_eq!(value["error"]["details"]["instance_stopped"].as_bool(), Some(true), "{}", text);
        let root = sys::join(&home, "rt/agent-v1");
        assert!(!sys::exists(&sys::join(&root, "supervisor.running")));
        let manifest = sys::read_json(&sys::join(&root, "profile/NativeMessagingHosts/com.paretocybernetics.overseer_browser.json"), 4096).unwrap();
        assert_eq!(protocol::text(&manifest, "path"), sys::join(&sys::resolve(&home), "rt/agent-v1/overseer-browser-native-host").replace("/private/tmp", "/tmp"));
        let state = sys::read_json(&sys::join(&root, "isolation-state.json"), 65536).unwrap();
        assert_eq!(protocol::text(&state, "extension_version"), "9.9.9");
        assert_eq!(protocol::text(&state, "chrome_version"), "Stand-in 1");
        assert_eq!(state["quit_requested"].as_bool(), Some(true));
        let log = sys::read_text(&sys::join(&root, "chrome.log"), 65536).unwrap_or(String::new());
        assert!(!log.contains("launchd refused"), "{}", log);
    }
    sys::remove_tree(&home);
}

// A QA pack is complete or says why, and never overwrites earlier evidence.
#[test]
fn qa_pack_reports_and_protects_evidence() {
    let bin = sys::env("OVERSEER_BROWSER_TEST_BIN");
    if bin.is_empty() { return; }
    let home = sys::join("/tmp", &format!("ob-qa-{}", sys::random_hex(5)));
    let pack = sys::join(&home, "pack");
    sys::mkdirs(&sys::join(&home, "rt")).unwrap();
    let first = cli(&bin, &home, &format!("qa pack {} --timeout 0.3", pack));
    assert_eq!(first.0, 1);
    let manifest = sys::read_json(&sys::join(&pack, "manifest.json"), 65536).unwrap();
    assert_eq!(manifest["complete"].as_bool(), Some(false));
    assert_eq!(manifest["artifacts"].as_array().unwrap().len(), 4);
    assert_eq!(sys::lstat(&pack).unwrap().mode, 448);
    let second = cli(&bin, &home, &format!("qa pack {}", pack));
    assert!(second.1.contains("native_io_error"), "{}", second.1);
    sys::remove_tree(&home);
}

// update --check and a verified self-update from a local release folder.
#[test]
fn update_verifies_before_installing() {
    let bin = sys::env("OVERSEER_BROWSER_TEST_BIN");
    if bin.is_empty() { return; }
    let home = sys::join("/tmp", &format!("ob-up-{}", sys::random_hex(5)));
    let release = sys::join(&home, "release");
    let tool = sys::join(&home, "tool");
    let current = crate::cli::CLI_VERSION;
    sys::mkdirs(&release).unwrap();
    sys::mkdirs(&sys::join(&tool, &format!("releases/release-{}", current))).unwrap();
    std::fs::write(sys::join(&tool, &format!("releases/release-{}/VERSION", current)), format!("{}\n", current)).unwrap();
    std::fs::write(sys::join(&home, "latest.json"), "{\"tag_name\":\"v99.0.0\",\"body\":\"notes\"}").unwrap();
    let installer = "#!/bin/sh\nmkdir -p \"$OVERSEER_BROWSER_HOME/releases/release-99.0.0\"\necho 99.0.0 > \"$OVERSEER_BROWSER_HOME/releases/release-99.0.0/VERSION\"\n";
    std::fs::write(sys::join(&release, "install.sh"), installer).unwrap();
    std::fs::write(sys::join(&release, "overseer-browser.tar.gz"), "bundle").unwrap();
    let sums = |bundle: &str| format!("{}  overseer-browser.tar.gz\n{}  install.sh\n", bundle, std::crypto::sha256::str(installer));
    let run = |line: &str| {
        let args: Vec<String> = line.split(" ").map(|s| s.to_string()).collect();
        let out = Command::new(&bin).args(&args)
            .env("HOME", &home).env("OVERSEER_BROWSER_HOME", &tool).env("OVERSEER_BROWSER_CACHE_DIR", sys::join(&home, "cache"))
            .env("OVERSEER_BROWSER_UPDATE_API", format!("file://{}/latest.json", home))
            .env("OVERSEER_BROWSER_RELEASE_BASE", format!("file://{}", release))
            .stdin(Stdio::null()).output().unwrap();
        (out.status.code().unwrap_or(-1) as i64, String::from_utf8_lossy(&out.stdout).to_string())
    };
    let check = run("update --check");
    assert_eq!(check.0, 10, "{}", check.1);
    std::fs::write(sys::join(&release, "SHA256SUMS"), sums(&std::crypto::sha256::str("other"))).unwrap();
    let refused = run("update");
    assert!(refused.0 == 1 && refused.1.contains("checksum_mismatch"), "{}", refused.1);
    assert!(sys::is_dir(&sys::join(&tool, &format!("releases/release-{}", current))));
    std::fs::write(sys::join(&release, "SHA256SUMS"), sums(&std::crypto::sha256::str("bundle"))).unwrap();
    let done = run("update");
    assert!(done.0 == 0 && done.1.contains("\"installed\":\"99.0.0\""), "{}", done.1);
    assert!(sys::is_dir(&sys::join(&tool, &format!("previous/release-{}", current))));
    sys::remove_tree(&home);
}
