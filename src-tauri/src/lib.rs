pub mod askpass;
pub mod ssh_prompt;
pub mod cli;
mod clone_progress;
mod commands;
mod commit_flow;
mod config;
mod credentials;
mod encrypted_file_store;
mod error;
mod exec_policy;
mod git_cli;
mod identity_resolve;
mod in_memory_store;
mod keyring_store;
mod oauth_listener;
mod personal_defaults;
mod process_ext;
mod provider;
mod provider_pr;
mod repo_busy;
mod repo_move;
mod layout;
mod lfs;
mod tls_config;
mod token_refresh;
mod webview_watchdog;
mod window_fit;

use clone_progress::CloneRegistry;
use commands::oauth::OAuthFlowState;
use config::ConfigState;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Persist Rust panics to crash.log (+ the audit log) before the default
    // hook runs, so a backend panic leaves a durable trace instead of only a
    // console line the user never sees. Chains — the default hook still
    // prints to stderr / aborts as usual.
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "unknown location".to_string());
        let msg = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "<non-string panic payload>".to_string());
        let thread = std::thread::current()
            .name()
            .unwrap_or("unnamed")
            .to_string();
        let record = format!("thread '{thread}' panicked at {location}:\n{msg}");
        let _ = config::append_crash(&record);
        let _ = config::append_audit(&format!("panic {location}: {msg}"));
        default_hook(info);
    }));

    let cfg = config::load_or_init().unwrap_or_else(|e| {
        eprintln!("[gitsktop] failed to load config: {e}; using default");
        config::Config::default()
    });

    crate::exec_policy::sync_from_config(&cfg);

    // Write the GIT_ASKPASS shim once at startup so every spawned git op can
    // point GIT_ASKPASS at it. Non-fatal on failure (push/pull just won't have
    // credential helper coverage until next launch).
    if let Err(e) = askpass::init_shim() {
        eprintln!("[gitsktop] askpass shim init failed: {e}");
    }

    let startup_intents = commands::cli_intent::startup_intents();

    tauri::Builder::default()
        // Single-instance MUST be the first plugin registered (Tauri
        // requirement). A second launch hands its argv to this callback in the
        // already-running process instead of opening a duplicate window; we
        // surface the existing window (unminimize + focus) and queue whatever
        // `gitsktop open` / `clone` asked for, resolved against *its* cwd.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            use tauri::Manager;
            commands::cli_intent::receive_from_second_instance(app, &argv, &cwd);
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Before window-state reads its file: shrink a saved size that no
        // screen could show (it can grow on every restart on scaled Wayland).
        .plugin(window_fit::init())
        // Only what can't be wrong later. DECORATIONS would fight
        // `decorations: false`, and VISIBLE would have a window that was hidden
        // by "hide on close" come back hidden with no way to reach it.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED
                        | tauri_plugin_window_state::StateFlags::FULLSCREEN,
                )
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        // Inert until `commands::updater` says otherwise: nothing runs until a
        // command asks, and those refuse in an unconfigured build.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(ConfigState(Mutex::new(cfg)))
        .manage(commands::cli_intent::PendingCliIntents(Mutex::new(startup_intents)))
        .manage(OAuthFlowState(Mutex::new(HashMap::new())))
        .manage(Arc::new(CloneRegistry::default()))
        .manage(commands::updater::PendingUpdate::default())
        .manage(webview_watchdog::Watchdog::new())
        .on_window_event(|window, event| {
            use tauri::Manager;
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let hide = window
                    .state::<ConfigState>()
                    .0
                    .lock()
                    .map(|c| c.preferences.hide_on_close)
                    .unwrap_or(false);
                if hide {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            // Non-fatal: without it ssh keeps BatchMode and fails the old way.
            if let Err(e) = ssh_prompt::start(app.handle().clone()) {
                eprintln!("[gitsktop] ssh prompt broker failed to start: {e}");
            }
            {
                use tauri::Manager;
                let dog = app.state::<Arc<webview_watchdog::Watchdog>>().inner().clone();
                webview_watchdog::start(app.handle().clone(), dog);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::workspace::list_workspaces,
            commands::workspace::get_active_workspace_id,
            commands::workspace::set_active_workspace,
            commands::workspace::create_workspace,
            commands::workspace::delete_workspace,
            commands::workspace::rename_workspace,
            commands::workspace::set_workspace_branch_template,
            commands::workspace::set_workspace_commit_settings,
            commands::repo::git_commit_template,
            commands::workspace::recolor_workspace,
            commands::workspace::reorder_workspaces,
            commands::workspace::reorder_workspace_repos,
            commands::workspace::set_workspace_logo,
            commands::workspace::add_repo_to_workspace,
            commands::workspace::remove_repo_from_workspace,
            commands::workspace::move_repos_between_workspaces,
            commands::workspace::relocate_repo,
            commands::workspace::set_workspace_folder,
            commands::workspace::preflight_repo_move,
            commands::workspace::move_repo_to_workspace_folder,
            commands::layout::export_layout,
            commands::layout::plan_layout_import,
            commands::layout::apply_layout_import,
            commands::workspace::set_workspace_default_identity,
            commands::workspace::set_repo_identity_override,
            commands::workspace::set_remote_identity_override,
            commands::workspace::set_repo_excluded_paths,
            commands::workspace::set_repo_alias,
            commands::workspace::set_repo_external_editor,
            commands::cli_intent::take_pending_cli_intents,
            commands::cli_intent::resolve_repo_toplevel,
            commands::workspace::set_repo_pinned,
            commands::workspace::discover_git_repos,
            commands::workspace::append_audit_event,
            commands::repo::get_repo_status,
            commands::repo::get_last_fetched_at,
            commands::repo::resolve_worktree_files,
            commands::repo::get_repo_statuses,
            commands::repo::get_checkout_infos,
            commands::repo::list_commits,
            commands::repo::search_commits,
            commands::repo::count_commits,
            commands::repo::list_working_changes,
            commands::repo::list_branches,
            commands::repo::recent_branches,
            commands::repo::branch_divergence,
            commands::repo::merged_branches,
            commands::repo::switch_branch,
            commands::repo::switch_branch_dirty,
            commands::repo::merge_preflight,
            commands::repo::precommit_warnings,
            commands::repo::discard_untracked_permanently,
            commands::repo::clear_config_lock,
            commands::repo::trust_repo_directory,
            commands::repo::stash_show,
            commands::repo::reset_to_commit,
            commands::repo::create_branch,
            commands::repo::create_orphan_branch,
            commands::repo::delete_branch,
            commands::repo::delete_remote_branch,
            commands::repo::rename_branch,
            commands::repo::merge_branch,
            commands::repo::merge_squash,
            commands::repo::rebase_onto,
            commands::repo::checkout_sha,
            commands::repo::checkout_sha_stashed,
            commands::repo::cherry_pick_commit,
            commands::repo::read_gitignore,
            commands::repo::write_gitignore,
            commands::repo::append_gitignore_patterns,
            commands::repo::undo_tip_commit,
            commands::repo::get_repo_git_user,
            commands::repo::set_repo_git_user,
            commands::repo::list_remotes,
            commands::repo::add_remote,
            commands::repo::remove_remote,
            commands::repo::rename_remote,
            commands::repo::set_remote_fetch_url,
            commands::repo::add_remote_push_url,
            commands::repo::remove_remote_push_url,
            commands::repo::fetch,
            commands::repo::pull,
            commands::repo::push,
            commands::repo::push_refspec,
            commands::repo::rev_list_pending,
            commands::repo::is_ancestor,
            commands::repo::ls_remote_url,
            commands::repo::current_head_sha,
            commands::repo::push_remote_name,
            commands::repo::resolve_effective_identity,
            commands::repo::ls_remote_sha,
            commands::repo::continue_operation,
            commands::repo::abort_operation,
            commands::repo::skip_operation,
            commands::repo::resolve_conflict_side,
            commands::repo::has_conflict_markers,
            commands::repo::revert_create_commit,
            commands::repo::revert_rewrite_history,
            commands::repo::undo_last_op,
            commands::repo::reset_to_sha,
            commands::repo::get_commit_diff,
            commands::repo::get_range_diff,
            commands::repo::get_branch_compare,
            commands::repo::check_git_available,
            commands::repo::init_repo,
            commands::repo::clone_repo,
            commands::repo::resolve_identity_for_url,
            commands::repo::list_identities_for_url,
            commands::repo::cancel_clone,
            commands::repo::list_worktrees,
            commands::repo::add_worktree,
            commands::repo::remove_worktree,
            commands::repo::prune_worktrees,
            commands::repo::branch_checked_out_elsewhere,
            commands::repo::list_stashes,
            commands::repo::stash_push,
            commands::repo::stash_rename,
            commands::repo::stash_pop,
            commands::repo::stash_apply,
            commands::repo::restore_left_stash,
            commands::repo::stash_drop,
            commands::repo::cherry_pick_commits,
            commands::repo::cherry_pick_commits_to_branch,
            commands::repo::squash_commits_cmd,
            commands::repo::reorder_commits_cmd,
            commands::repo::rebase_todo,
            commands::repo::list_tags,
            commands::repo::create_tag,
            commands::repo::delete_tag,
            commands::repo::delete_remote_tag,
            commands::repo::push_tag,
            commands::repo::delete_path_to_trash,
            commands::repo::stage_file,
            commands::repo::unstage_file,
            commands::repo::stage_hunks,
            commands::repo::unstage_hunks,
            commands::repo::stage_lines,
            commands::repo::unstage_lines,
            commands::repo::discard_lines,
            commands::repo::restore_discard,
            commands::repo::discard_file_changes,
            commands::repo::discard_changes_bulk,
            commands::repo::commit,
            commands::repo::get_working_diff,
            commands::repo::export_changed_files,
            commands::repo::get_last_export_target_dir,
            commands::identity::list_identities,
            commands::identity::create_identity,
            commands::identity::update_identity,
            commands::identity::delete_identity,
            commands::identity::set_identity_auth,
            commands::identity::set_identity_signing,
            commands::identity::set_global_git_config,
            commands::identity::get_global_git_user,
            commands::signing::list_gpg_secret_keys,
            commands::signing::list_ssh_signing_keys,
            commands::account::validate_pat,
            commands::account::sign_in_with_pat,
            commands::account::validate_user_pass,
            commands::account::sign_in_with_user_pass,
            commands::account::sign_out,
            commands::account::resolve_provider_for_url,
            commands::account::get_repo_visibility,
            commands::account::get_branch_access,
            commands::account::fork_preview,
            commands::account::fork_and_retarget,
            commands::repo::resolve_default_branch,
            commands::repo::update_from_default_branch,
            commands::repo::set_repo_default_branch,
            ssh_prompt::answer_ssh_prompt,
            commands::pull_request::get_current_pr,
            commands::pull_request::get_pr_checks,
            commands::pull_request::list_prs,
            commands::pull_request::prepare_create_pr,
            commands::pull_request::pr_compare_url,
            commands::pull_request::create_pr,
            commands::pull_request::checkout_pr,
            commands::account::list_provider_profiles,
            commands::account::register_provider_host,
            commands::account::remove_provider_host,
            commands::account::list_user_repos,
            commands::account::list_identity_emails,
            commands::account::list_owner_options,
            commands::account::publish_repository,
            commands::account::resolve_missing_remote,
            commands::account::create_missing_remote,
            commands::account::refresh_all_oauth_identities,
            commands::credential_store::precheck_credential_store,
            commands::credential_store::launch_seahorse,
            commands::credential_store::detect_linux_distro,
            commands::credential_store::install_keyring_packages,
            commands::credential_store::repair_default_keyring,
            commands::credential_store::migrate_credential_backend,
            commands::credential_store::purge_credential_backend,
            commands::git_health::precheck_git,
            commands::hooks::repo_hooks_status,
            commands::hooks::allow_repo_hooks,
            commands::hooks::revoke_repo_hooks,
            commands::hooks::read_repo_hook,
            commands::lfs::lfs_status,
            commands::lfs::lfs_install_local,
            commands::lfs::lfs_track_preview,
            commands::lfs::lfs_track_files,
            commands::git_health::install_git_packages,
            commands::oauth::start_oauth_flow,
            commands::oauth::oauth_client_info,
            commands::oauth::poll_oauth_flow,
            commands::oauth::finalize_oauth_signin,
            commands::oauth::cancel_oauth_flow,
            commands::oauth::upsert_oauth_override,
            commands::oauth::delete_oauth_override,
            commands::oauth::list_oauth_overrides,
            commands::oauth::list_tls_insecure_hosts,
            commands::oauth::add_tls_insecure_host,
            commands::oauth::remove_tls_insecure_host,
            commands::preferences::get_preferences,
            commands::preferences::list_monospace_fonts,
            commands::preferences::set_preferences,
            commands::preferences::default_repos_dir,
            commands::preferences::config_dir_path,
            commands::editors::detect_editors,
            commands::editors::open_in_editor,
            commands::diff_tools::detect_diff_tools,
            commands::diff_tools::merge_with_tool,
            commands::shells::detect_shells,
            commands::shells::open_in_shell,
            commands::new_repository::create_repository,
            commands::window::toggle_devtools,
            commands::window::is_devtools_open,
            commands::window::read_image_as_data_url,
            commands::window::read_image_blob_at,
            commands::window::resolve_blob_oid,
            commands::window::read_text_blob_at,
            commands::app_shell::quit_app,
            commands::app_shell::show_notification,
            commands::app_shell::note_repo_opened,
            commands::app_shell::list_recent_repos,
            commands::updater::updater_status,
            commands::updater::updater_check,
            commands::updater::updater_install,
            commands::tutorial::create_tutorial_repo,
            commands::tutorial::tutorial_state,
            commands::tutorial::end_tutorial,
            webview_watchdog::webview_heartbeat,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
