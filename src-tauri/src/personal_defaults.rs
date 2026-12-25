use crate::config::ProviderKind;

pub struct Entry {
    pub name: Option<&'static str>,
    pub kind: ProviderKind,
    pub hosts: &'static [&'static str],
    pub oauth_client_id: &'static str,
    pub oauth_client_secret: Option<&'static str>,
}

include!(concat!(env!("OUT_DIR"), "/personal_defaults.rs"));

pub fn entries() -> &'static [Entry] {
    ENTRIES
}

pub fn client_id_for(host: &str, kind: &ProviderKind) -> Option<String> {
    for e in ENTRIES.iter() {
        if &e.kind == kind && e.hosts.iter().any(|h| h.eq_ignore_ascii_case(host)) {
            return Some(e.oauth_client_id.to_string());
        }
    }
    None
}

pub fn client_secret_for(host: &str, kind: &ProviderKind) -> Option<String> {
    for e in ENTRIES.iter() {
        if &e.kind == kind && e.hosts.iter().any(|h| h.eq_ignore_ascii_case(host)) {
            return e.oauth_client_secret.map(|s| s.to_string());
        }
    }
    None
}
