//! Single source of truth for CLI output line formats. Every line is one
//! awk/regex-friendly record so tooling (scripts and agents that wrap
//! `gitsktop push`) doesn't have to parse `git push`'s prose.

use crate::error::{AuthHint, AuthScheme};

pub fn print_pushed(branch: &str, sha_short: &str, remote: &str) {
    println!("PUSHED {branch} {sha_short} -> {remote}/{branch}");
}

pub fn print_up_to_date(branch: &str) {
    println!("UP-TO-DATE {branch}");
}

pub fn print_would_push(branch: &str, sha_short: &str, remote: &str) {
    println!("WOULD-PUSH {branch} {sha_short} -> {remote}/{branch}");
}

pub fn print_error_trailer(
    branch: &str,
    scheme: AuthScheme,
    hint: AuthHint,
    remote_url: Option<&str>,
) {
    let remote = remote_url.unwrap_or("?");
    eprintln!(
        "ERROR {branch} {}:{} (operation=push, remote={remote})",
        scheme_str(scheme),
        hint_str(hint)
    );
}

fn scheme_str(s: AuthScheme) -> &'static str {
    match s {
        AuthScheme::Https => "https",
        AuthScheme::Ssh => "ssh",
        AuthScheme::Unknown => "unknown",
    }
}

fn hint_str(h: AuthHint) -> &'static str {
    match h {
        AuthHint::BadCredentials => "bad_credentials",
        AuthHint::NoCredentials => "no_credentials",
        AuthHint::InsufficientScope => "insufficient_scope",
        AuthHint::SshPubkey => "ssh_pubkey",
        AuthHint::TerminalPromptsDisabled => "terminal_prompts_disabled",
        AuthHint::TlsCertInvalid => "tls_cert_invalid",
        AuthHint::PermissionDenied => "permission_denied",
        AuthHint::SamlRequired => "saml_required",
        AuthHint::SshHostKeyChanged => "ssh_host_key_changed",
        AuthHint::Generic => "generic",
    }
}
