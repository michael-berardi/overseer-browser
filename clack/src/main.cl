// One binary: the CLI, the Chrome native host (`overseer-browser host`, or when started as
// overseer-browser-host or by Chrome with its origin), and the detached helpers.
mod sys;
mod protocol;
mod domq;
mod runtime;
mod isolation;
mod host;
mod temp;
mod errors;
mod qa;
mod evidence;
mod updates;
mod commands;
mod cli;
mod maintain;
#[cfg(test)]
mod e2e;

fn main() {
    sys::init();
    let mut args: Vec<String> = Vec::new();
    let mut program = String::new();
    for (i, a) in std::env::args().enumerate() { if i == 0 { program = a.clone(); } else { args.push(a.clone()); } }
    let first = if args.is_empty() { String::new() } else { args[0].clone() };
    let mut rest: Vec<String> = Vec::new();
    for i in 1..args.len() { rest.push(args[i].clone()); }
    let code: i32 = if sys::base(&program) == "overseer-browser-host" || first.starts_with("chrome-extension://") {
        host::run(&args)
    } else {
        match first.as_str() {
            "host" => host::run(&rest),
            "__supervise" => if rest.len() == 4 {
                match isolation::supervise(&rest[0], &rest[1], &rest[2], &rest[3]) { Ok(_) => 0, Err(e) => { sys::err_line(&format!("overseer-browser: {}", e)); 1 } }
            } else { 2 },
            "__detach" => { if rest.len() == 1 { isolation::detach(&rest[0]); } 1 }
            "__background" => updates::background(&rest),
            "__manifest" => if rest.len() == 2 {
                match runtime::write_manifest(&rest[0], &rest[1]) { Ok(_) => 0, Err(e) => { sys::err_line(&format!("overseer-browser: {}", e)); 1 } }
            } else { 2 },
            "__prune-runtimes" => maintain::prune_runtimes(&rest),
            "__refresh-extension" => maintain::refresh_extension(&rest),
            "select-relay" => if rest.len() == 1 { cli::select_relay(&rest[0]) } else { sys::err_line("usage: overseer-browser select-relay RUNTIME_ROOT"); 2 },
            _ => cli::run(&args),
        }
    };
    std::process::exit(code);
}
