// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Early dispatch: when invoked as a GIT_ASKPASS helper, the same binary
    // serves the credential prompt and exits before Tauri ever starts. The
    // shim script (written by askpass::init_shim at app startup) re-execs us
    // with `--askpass <prompt>` and the env vars Gitsktop set when spawning
    // git.
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--askpass") {
        let prompt = args.get(2).cloned().unwrap_or_default();
        gitsktop_lib::askpass::handle_askpass_invocation(&prompt);
    }

    // Headless CLI subcommands. Each branch calls std::process::exit and never
    // returns — so the webview, OAuth listener, Mutex<Config> singleton, etc.
    // never spin up when the binary runs as a CLI. Only the no-subcommand
    // (or non-flag positional) case proceeds past this match into GUI mode.
    match args.get(1).map(String::as_str) {
        Some("push") => gitsktop_lib::cli::dispatch_push(&args[2..]),
        Some("credential") => gitsktop_lib::cli::dispatch_credential(&args[2..]),
        // These two reach the GUI, so a bad one has to stop here: exiting after
        // the single-instance handoff would report success for a no-op.
        Some("open") | Some("clone") => {
            let cwd = std::env::current_dir().unwrap_or_default();
            if let Err(e) = gitsktop_lib::cli::parse_gui_intent(&args, &cwd) {
                eprintln!("gitsktop: {e}");
                gitsktop_lib::cli::print_help();
                std::process::exit(2);
            }
        }
        Some("--version") | Some("-V") => {
            println!("gitsktop {}", env!("CARGO_PKG_VERSION"));
            std::process::exit(0);
        }
        Some("--help") | Some("-h") => {
            gitsktop_lib::cli::print_help();
            std::process::exit(0);
        }
        Some(s) if s.starts_with('-') => {
            eprintln!("gitsktop: unknown flag {s}");
            gitsktop_lib::cli::print_help();
            std::process::exit(2);
        }
        _ => { /* no subcommand → fall through to GUI */ }
    }

    // webkit2gtk's DMABUF renderer + accelerated compositor don't blit frames
    // to the X11 window under VirtualBox VMSVGA, some VMware/SVGA configs, and
    // older Mesa stacks — the DOM renders, the user sees white. Cargo's
    // [env] block in .cargo/config.toml covers `tauri dev`, but doesn't reach
    // the production binary, so set them here too. Harmless on bare metal;
    // macOS (WKWebView) and Windows (WebView2) ignore them.
    #[cfg(target_os = "linux")]
    {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
    }

    gitsktop_lib::run()
}
