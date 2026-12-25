//! Per-host TLS bypass agents for `ureq`.
//!
//! Some users connect to self-hosted Forgejo / Gitea / GitLab instances with
//! self-signed or expired certificates. Adding the CA to the OS trust store
//! is the right long-term fix, but Gitsktop also offers an opt-in per-host
//! bypass via Preferences → Accounts → Trusted hosts (stored in
//! `Config.tls_insecure_hosts`).
//!
//! When a host is on the trusted list, HTTP calls route through the
//! `insecure_agent` which uses a `rustls::ClientConfig` with a custom
//! `ServerCertVerifier` that accepts any certificate. The plain-string check
//! `is_host_insecure(cfg, host)` is the single source of truth — every
//! caller in `provider.rs` resolves it before picking an agent.

use crate::config::Config;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

#[derive(Debug)]
struct NoVerifier;

impl ServerCertVerifier for NoVerifier {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        vec![
            SignatureScheme::RSA_PKCS1_SHA256,
            SignatureScheme::RSA_PKCS1_SHA384,
            SignatureScheme::RSA_PKCS1_SHA512,
            SignatureScheme::ECDSA_NISTP256_SHA256,
            SignatureScheme::ECDSA_NISTP384_SHA384,
            SignatureScheme::ECDSA_NISTP521_SHA512,
            SignatureScheme::RSA_PSS_SHA256,
            SignatureScheme::RSA_PSS_SHA384,
            SignatureScheme::RSA_PSS_SHA512,
            SignatureScheme::ED25519,
        ]
    }
}

/// Build a rustls config that accepts any server certificate. Used only by
/// the insecure agent — never by the default one.
fn build_insecure_tls_config() -> Arc<rustls::ClientConfig> {
    // Install ring as the default CryptoProvider once. ureq does this too;
    // it's idempotent and `install_default` returns Err if already set.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let cfg = rustls::ClientConfig::builder()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(NoVerifier))
        .with_no_client_auth();
    Arc::new(cfg)
}

static INSECURE_AGENT: LazyLock<ureq::Agent> = LazyLock::new(|| {
    ureq::AgentBuilder::new()
        .tls_config(build_insecure_tls_config())
        .timeout(Duration::from_secs(30))
        .build()
});

static SECURE_AGENT: LazyLock<ureq::Agent> = LazyLock::new(|| {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(30))
        .build()
});

/// Pick the right agent for a host. Callers resolve `insecure` once from
/// `Config.tls_insecure_hosts` before each request.
pub fn agent_for(insecure: bool) -> &'static ureq::Agent {
    if insecure {
        &INSECURE_AGENT
    } else {
        &SECURE_AGENT
    }
}

/// Look up whether a host has opted out of TLS verification.
pub fn is_host_insecure(cfg: &Config, host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    cfg.tls_insecure_hosts
        .iter()
        .any(|x| x.eq_ignore_ascii_case(&h))
}
