//! Pull / merge request REST calls for GitHub, GitLab and Forgejo/Gitea.
//!
//! Separate from `provider.rs` because this path needs what `http_get_json` and
//! `http_post_json` deliberately hide: the status, the `ETag` and the quota
//! headers. A 304 is not JSON, a 429 has to say how long to wait, and those two
//! helpers word 400/403/404/422 as repository-creation failures.
//!
//! Everything a forge returns here is data from whoever opened the PR. Branch
//! names only ever reach a URL through `urlencode`, and a web URL only reaches
//! the UI through `safe_web_url`.

use crate::config::ProviderKind;
use crate::error::{AppError, AppResult, AuthHint};
use crate::provider::{
    gitea_auth_header, github_api_base, github_token, gitlab_auth_header, urlencode, AuthSecret,
    USER_AGENT,
};
use crate::tls_config;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::{Mutex, OnceLock};

/// First-page size for the repository list. The dialog says when it may have
/// been cut off rather than paging through a large repository's queue.
pub const PR_LIST_PAGE: usize = 30;
/// How far Forgejo/Gitea are searched for the current branch's PR. Their list
/// has no reliable head filter (see `gitea_current_pr`).
const GITEA_CURRENT_PAGES: u32 = 3;
const GITEA_PAGE_SIZE: usize = 50;
/// One ref with more check runs than this is reported as partial, not success.
const GITHUB_CHECK_PAGES: u32 = 3;
const ETAG_CACHE_ENTRIES: usize = 64;
const MAX_WAIT_SECS: u64 = 3600;
const DEFAULT_WAIT_SECS: u64 = 60;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PullRequest {
    /// GitHub/Forgejo `number`; GitLab `iid`, the one people quote.
    pub number: u64,
    pub title: String,
    /// `None` when the forge returned something other than an http(s) URL on
    /// the repository's own host. The UI then offers no open action.
    pub url: Option<String>,
    pub state: String,
    pub draft: bool,
    pub head_ref: String,
    pub base_ref: String,
    pub head_sha: String,
    pub author: Option<String>,
    /// The head lives in another repository, or that repository is gone. Its
    /// code is untrusted and the checkout dialog says so.
    pub is_fork: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ChecksState {
    /// Nothing reported for this commit.
    None,
    Pending,
    Success,
    Failure,
    /// Reported, but not enough to call it either way.
    Unknown,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PrChecks {
    pub state: ChecksState,
    pub total: u64,
    pub failed: u64,
    pub sha: String,
}

pub struct NewPr<'a> {
    pub title: &'a str,
    pub body: &'a str,
    pub head: &'a str,
    pub base: &'a str,
}

// -- URL rules ---------------------------------------------------------------

/// `owner/name` (`group/sub/name` on GitLab) safe to interpolate into an API
/// URL. It comes from a remote URL, which a cloned repository's config controls,
/// and the request carries a token.
pub fn valid_repo_path(kind: &ProviderKind, path: &str) -> bool {
    let segments: Vec<&str> = path.split('/').collect();
    let count_ok = if matches!(kind, ProviderKind::GitLab) {
        segments.len() >= 2
    } else {
        segments.len() == 2
    };
    count_ok
        && segments.iter().all(|s| {
            !s.is_empty()
                && *s != "."
                && *s != ".."
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        })
}

/// The URL if it is http(s) on exactly `host` with no userinfo or port. Forges on
/// a non-default port are reported as unsupported before any call is made, so a
/// port here is a different server from the one the user is working with.
pub fn safe_web_url(raw: &str, host: &str) -> Option<String> {
    if raw.chars().any(|c| c.is_control() || c == '\\' || c == ' ') {
        return None;
    }
    let lower = raw.to_ascii_lowercase();
    let scheme_len = if lower.starts_with("https://") {
        8
    } else if lower.starts_with("http://") {
        7
    } else {
        return None;
    };
    let rest = &raw[scheme_len..];
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    rest[..end]
        .eq_ignore_ascii_case(host)
        .then(|| raw.to_string())
}

/// Encode a branch for a URL path, keeping its `/` separators.
fn encode_branch_path(branch: &str) -> String {
    branch
        .split('/')
        .map(urlencode)
        .collect::<Vec<_>>()
        .join("/")
}

/// Where a browser creates this PR. Generic hosts get `None`: there is no URL
/// shape it would be honest to guess. `web_url` is `RemoteInfo.web_url`, already
/// stripped of credentials.
pub fn compare_url(kind: &ProviderKind, web_url: &str, head: &str, base: &str) -> Option<String> {
    let web = web_url.trim_end_matches('/');
    match kind {
        ProviderKind::GitHub => Some(format!(
            "{web}/compare/{}...{}?expand=1",
            encode_branch_path(base),
            encode_branch_path(head)
        )),
        ProviderKind::GitLab => Some(format!(
            "{web}/-/merge_requests/new?merge_request%5Bsource_branch%5D={}&merge_request%5Btarget_branch%5D={}",
            urlencode(head),
            urlencode(base)
        )),
        ProviderKind::Gitea | ProviderKind::Forgejo => Some(format!(
            "{web}/compare/{}...{}",
            encode_branch_path(base),
            encode_branch_path(head)
        )),
        ProviderKind::Bitbucket => Some(format!(
            "{web}/pull-requests/new?source={}",
            urlencode(head)
        )),
        ProviderKind::Generic => None,
    }
}

// -- HTTP --------------------------------------------------------------------

#[derive(Debug, Default)]
struct Reply {
    status: u16,
    etag: Option<String>,
    retry_after: Option<String>,
    remaining: Option<String>,
    reset: Option<String>,
    total_count: Option<String>,
    body: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Op {
    Read,
    Create,
}

#[derive(Debug, PartialEq)]
enum Outcome {
    Json(Value),
    NotModified,
}

fn reply_from(resp: ureq::Response) -> Reply {
    let header = |names: &[&str]| {
        names
            .iter()
            .find_map(|n| resp.header(n))
            .map(str::to_string)
    };
    let mut reply = Reply {
        status: resp.status(),
        etag: header(&["ETag"]),
        retry_after: header(&["Retry-After"]),
        remaining: header(&["X-RateLimit-Remaining", "RateLimit-Remaining"]),
        reset: header(&["X-RateLimit-Reset", "RateLimit-Reset"]),
        total_count: header(&["X-Total-Count"]),
        body: String::new(),
    };
    reply.body = resp.into_string().unwrap_or_default();
    reply
}

fn http_send(
    method: &str,
    url: &str,
    headers: &[(String, String)],
    body: Option<&Value>,
    insecure: bool,
) -> AppResult<Reply> {
    let agent = tls_config::agent_for(insecure);
    let mut req = agent
        .request(method, url)
        .set("User-Agent", USER_AGENT)
        .set("Accept", "application/json");
    for (k, v) in headers {
        req = req.set(k, v);
    }
    let sent = match body {
        Some(b) => req.send_json(b.clone()),
        None => req.call(),
    };
    match sent {
        Ok(resp) => Ok(reply_from(resp)),
        // ureq reports every 4xx/5xx as an error, and a 304 too on some paths.
        Err(ureq::Error::Status(_, resp)) => Ok(reply_from(resp)),
        Err(ureq::Error::Transport(t)) => Err(AppError::Config(format!("Network error: {t}"))),
    }
}

fn clamp_wait(secs: u64) -> u64 {
    secs.clamp(1, MAX_WAIT_SECS)
}

fn reset_wait(reply: &Reply, now: u64) -> Option<u64> {
    let reset = reply.reset.as_deref()?.trim().parse::<u64>().ok()?;
    Some(clamp_wait(reset.saturating_sub(now)))
}

fn quota_exhausted(reply: &Reply) -> bool {
    reply.remaining.as_deref().map(str::trim) == Some("0")
}

/// How long a refused request says to wait, or `None` if it wasn't refused for
/// rate. GitHub also rate limits with 403, where a missing scope uses the same
/// status, so 403 needs a positive signal.
fn rate_limit_wait(reply: &Reply, now: u64) -> Option<u64> {
    let limited = match reply.status {
        429 => true,
        403 => {
            reply.retry_after.is_some()
                || quota_exhausted(reply)
                || reply.body.to_ascii_lowercase().contains("rate limit")
        }
        _ => false,
    };
    if !limited {
        return None;
    }
    // An HTTP-date Retry-After is legal, and falls through to the default.
    if let Some(secs) = reply
        .retry_after
        .as_deref()
        .and_then(|v| v.trim().parse::<u64>().ok())
    {
        return Some(clamp_wait(secs));
    }
    if quota_exhausted(reply) {
        if let Some(wait) = reset_wait(reply, now) {
            return Some(wait);
        }
    }
    Some(DEFAULT_WAIT_SECS)
}

/// The forge's own sentence out of an error body. Bounded, since it is displayed.
fn forge_message(body: &str) -> String {
    let parsed = serde_json::from_str::<Value>(body).ok();
    let mut parts: Vec<String> = Vec::new();
    if let Some(v) = parsed.as_ref() {
        match v.get("message") {
            Some(Value::String(s)) => parts.push(s.clone()),
            Some(Value::Array(a)) => {
                parts.extend(a.iter().filter_map(Value::as_str).map(str::to_string))
            }
            _ => {}
        }
        if let Some(errors) = v.get("errors").and_then(Value::as_array) {
            parts.extend(
                errors
                    .iter()
                    .filter_map(|e| e.get("message").and_then(Value::as_str))
                    .map(str::to_string),
            );
        }
        if parts.is_empty() {
            if let Some(s) = v.get("error").and_then(Value::as_str) {
                parts.push(s.to_string());
            }
        }
    }
    let text = if parts.is_empty() {
        body.trim().to_string()
    } else {
        parts.join(" ")
    };
    text.chars().take(300).collect()
}

/// Turn a reply into a result. Pure, so every status is testable without a server.
fn classify(reply: &Reply, op: Op, host: &str, now: u64) -> AppResult<Outcome> {
    if let Some(retry_after_secs) = rate_limit_wait(reply, now) {
        return Err(AppError::RateLimited { retry_after_secs });
    }
    let message = forge_message(&reply.body);
    match reply.status {
        200..=299 => serde_json::from_str(&reply.body)
            .map(Outcome::Json)
            .map_err(|e| AppError::Config(format!("Provider returned invalid JSON: {e}"))),
        304 => Ok(Outcome::NotModified),
        401 => Err(AppError::ApiAuth {
            raw: "Bad credentials — the token was rejected (401).".into(),
            host: Some(host.to_string()),
            hint: AuthHint::BadCredentials,
        }),
        403 => Err(AppError::ApiAuth {
            raw: format!("Forbidden (403). The token may be missing a required scope. {message}"),
            host: Some(host.to_string()),
            hint: AuthHint::InsufficientScope,
        }),
        404 => Err(AppError::Config(
            "Not found (404). The repository is gone, or this account can't see it.".into(),
        )),
        // Forgejo and Gitea document 409 on this endpoint. GitLab sends it in practice,
        // naming the existing MR, though its API page does not list it.
        409 if op == Op::Create => Err(AppError::Config(already_exists(&message))),
        // GitHub's 422 also means "no commits between" or "no such head", so it
        // only counts when it says this.
        422 if op == Op::Create && message.to_ascii_lowercase().contains("already exists") => {
            Err(AppError::Config(already_exists(&message)))
        }
        status => Err(AppError::Config(format!(
            "The forge refused the request ({status}): {message}"
        ))),
    }
}

fn already_exists(message: &str) -> String {
    format!("A pull request for this branch already exists. {message}")
        .trim_end()
        .to_string()
}

// -- Per-account cooldown and ETag cache --------------------------------------
//
// In memory only. Both are keyed by a fingerprint of the credential so one
// account's cached answer or quota never applies to another. The hash is never
// written anywhere and the token is not recoverable from it in practice.

fn cooldowns() -> &'static Mutex<HashMap<String, u64>> {
    static C: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

fn etags() -> &'static Mutex<HashMap<String, (String, Value)>> {
    static C: OnceLock<Mutex<HashMap<String, (String, Value)>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn scope_for(host: &str, auth: &AuthSecret) -> String {
    let mut hasher = DefaultHasher::new();
    match auth {
        AuthSecret::Token { value, .. } => value.hash(&mut hasher),
        AuthSecret::UserPass { username, password } => {
            username.hash(&mut hasher);
            password.hash(&mut hasher);
        }
    }
    format!("{}#{:x}", host.to_ascii_lowercase(), hasher.finish())
}

fn check_cooldown(scope: &str, now: u64) -> AppResult<()> {
    let guard = cooldowns().lock().map_err(|_| poisoned())?;
    match guard.get(scope) {
        Some(until) if *until > now => Err(AppError::RateLimited {
            retry_after_secs: until - now,
        }),
        _ => Ok(()),
    }
}

fn note_quota(scope: &str, reply: &Reply, now: u64) {
    let wait = rate_limit_wait(reply, now).or_else(|| {
        // A success that spent the last request: don't send the next one.
        (reply.status < 400 && quota_exhausted(reply))
            .then(|| reset_wait(reply, now))
            .flatten()
    });
    if let (Some(wait), Ok(mut guard)) = (wait, cooldowns().lock()) {
        guard.insert(scope.to_string(), now + wait);
    }
}

fn poisoned() -> AppError {
    AppError::Config("pull request cache mutex poisoned".into())
}

struct Ctx<'a> {
    host: &'a str,
    scope: String,
    headers: Vec<(String, String)>,
    insecure: bool,
}

impl Ctx<'_> {
    fn get(&self, url: &str, use_etag: bool) -> AppResult<(Value, Option<u64>)> {
        let now = now_secs();
        check_cooldown(&self.scope, now)?;
        let key = format!("{}|{url}", self.scope);
        let cached = if use_etag {
            etags().lock().map_err(|_| poisoned())?.get(&key).cloned()
        } else {
            None
        };
        let mut headers = self.headers.clone();
        if let Some((tag, _)) = &cached {
            headers.push(("If-None-Match".to_string(), tag.clone()));
        }
        let reply = http_send("GET", url, &headers, None, self.insecure)?;
        note_quota(&self.scope, &reply, now);
        let total = reply
            .total_count
            .as_deref()
            .and_then(|v| v.trim().parse().ok());
        match classify(&reply, Op::Read, self.host, now)? {
            Outcome::NotModified => cached
                .map(|(_, v)| (v, total))
                .ok_or_else(|| AppError::Config("Unexpected 304 with nothing cached.".into())),
            Outcome::Json(v) => {
                if use_etag {
                    if let Some(tag) = reply.etag {
                        let mut guard = etags().lock().map_err(|_| poisoned())?;
                        if guard.len() >= ETAG_CACHE_ENTRIES {
                            guard.clear();
                        }
                        guard.insert(key, (tag, v.clone()));
                    }
                }
                Ok((v, total))
            }
        }
    }

    fn post(&self, url: &str, body: &Value) -> AppResult<Value> {
        let now = now_secs();
        check_cooldown(&self.scope, now)?;
        let reply = http_send("POST", url, &self.headers, Some(body), self.insecure)?;
        note_quota(&self.scope, &reply, now);
        match classify(&reply, Op::Create, self.host, now)? {
            Outcome::Json(v) => Ok(v),
            Outcome::NotModified => Err(AppError::Config("Unexpected 304 on create.".into())),
        }
    }
}

// -- Shared parsing ----------------------------------------------------------

fn str_at<'v>(v: &'v Value, pointer: &str) -> Option<&'v str> {
    v.pointer(pointer).and_then(Value::as_str)
}

fn required(v: &Value, pointer: &str) -> AppResult<String> {
    str_at(v, pointer)
        .map(str::to_string)
        .ok_or_else(|| AppError::Config(format!("Provider response missing '{pointer}'")))
}

/// GitHub and Forgejo/Gitea share this shape. A null `head.repo` means the fork
/// was deleted. Comparing head to `base.repo` rather than to the remote URL keeps
/// a renamed repository, which the API serves through a redirect, from turning
/// every PR into a "fork".
fn parse_github_shape(v: &Value, host: &str, repo_path: &str) -> AppResult<PullRequest> {
    let number = v
        .get("number")
        .and_then(Value::as_u64)
        .ok_or_else(|| AppError::Config("Provider response missing 'number'".into()))?;
    let base_repo = str_at(v, "/base/repo/full_name").unwrap_or(repo_path);
    let is_fork = !str_at(v, "/head/repo/full_name")
        .is_some_and(|head| head.eq_ignore_ascii_case(base_repo));
    Ok(PullRequest {
        number,
        title: required(v, "/title")?,
        url: str_at(v, "/html_url").and_then(|u| safe_web_url(u, host)),
        state: str_at(v, "/state").unwrap_or("open").to_string(),
        draft: v.get("draft").and_then(Value::as_bool).unwrap_or(false),
        head_ref: required(v, "/head/ref")?,
        base_ref: required(v, "/base/ref")?,
        head_sha: required(v, "/head/sha")?,
        // Nullable on GitHub's list response (deleted users).
        author: str_at(v, "/user/login").map(str::to_string),
        is_fork,
    })
}

fn parse_gitlab_mr(v: &Value, host: &str) -> AppResult<PullRequest> {
    let number = v
        .get("iid")
        .and_then(Value::as_u64)
        .ok_or_else(|| AppError::Config("GitLab response missing 'iid'".into()))?;
    let source = v.get("source_project_id").and_then(Value::as_u64);
    let target = v.get("target_project_id").and_then(Value::as_u64);
    let state = str_at(v, "/state").unwrap_or("opened");
    Ok(PullRequest {
        number,
        title: required(v, "/title")?,
        url: str_at(v, "/web_url").and_then(|u| safe_web_url(u, host)),
        state: if state == "opened" { "open" } else { state }.to_string(),
        draft: v.get("draft").and_then(Value::as_bool).unwrap_or(false),
        head_ref: required(v, "/source_branch")?,
        base_ref: required(v, "/target_branch")?,
        head_sha: str_at(v, "/sha").unwrap_or("").to_string(),
        author: str_at(v, "/author/username").map(str::to_string),
        is_fork: source.is_none() || source != target,
    })
}

fn parse_list<F>(val: &Value, what: &str, parse: F) -> AppResult<Vec<PullRequest>>
where
    F: Fn(&Value) -> AppResult<PullRequest>,
{
    val.as_array()
        .ok_or_else(|| AppError::Config(format!("{what}: expected array")))?
        .iter()
        .map(parse)
        .collect()
}

/// The PR for `branch`: head branch *and* head repository must match, so someone's
/// fork with a same-named branch isn't reported as yours. Several open ones show
/// the newest.
fn pick_current(prs: Vec<PullRequest>, branch: &str) -> Option<PullRequest> {
    prs.into_iter()
        .filter(|p| p.head_ref == branch && !p.is_fork)
        .max_by_key(|p| p.number)
}

fn is_commit_sha(sha: &str) -> bool {
    (7..=64).contains(&sha.len()) && sha.bytes().all(|b| b.is_ascii_hexdigit())
}

fn checked_sha(sha: &str) -> AppResult<&str> {
    if is_commit_sha(sha) {
        Ok(sha)
    } else {
        Err(AppError::Config("Not a commit id.".into()))
    }
}

fn state_from_counts(failed: u64, pending: u64, total: u64, partial: bool) -> ChecksState {
    if failed > 0 {
        ChecksState::Failure
    } else if pending > 0 {
        ChecksState::Pending
    } else if partial {
        // Ahead of the zero test: nothing seen in an unread source isn't "no checks".
        ChecksState::Unknown
    } else if total == 0 {
        ChecksState::None
    } else {
        ChecksState::Success
    }
}

/// `(failed, pending)` among commit statuses. The top-level `state` covers
/// statuses beyond the returned page, so it can raise the count from zero.
fn count_statuses(v: &Value) -> (u64, u64, u64) {
    let items: &[Value] = v
        .get("statuses")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let total = v
        .get("total_count")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .max(items.len() as u64);
    if total == 0 {
        // GitHub documents "pending" for a commit with no statuses at all, which
        // must not read as CI running on every repository without CI.
        return (0, 0, 0);
    }
    let of = |wanted: &[&str]| {
        items
            .iter()
            .filter(|s| {
                s.get("state")
                    .and_then(Value::as_str)
                    .is_some_and(|st| wanted.contains(&st))
            })
            .count() as u64
    };
    let mut failed = of(&["failure", "error"]);
    let mut pending = of(&["pending"]);
    match v.get("state").and_then(Value::as_str) {
        Some("failure") | Some("error") if failed == 0 => failed = 1,
        Some("pending") if pending == 0 => pending = 1,
        _ => {}
    }
    (failed, pending, total)
}

// -- GitHub ------------------------------------------------------------------

fn github_ctx<'a>(host: &'a str, auth: &AuthSecret, insecure: bool) -> AppResult<Ctx<'a>> {
    let token = github_token(auth)?;
    Ok(Ctx {
        host,
        scope: scope_for(host, auth),
        headers: vec![
            ("Accept".into(), "application/vnd.github+json".into()),
            ("Authorization".into(), format!("Bearer {token}")),
            ("X-GitHub-Api-Version".into(), "2022-11-28".into()),
        ],
        insecure,
    })
}

pub fn github_list(
    host: &str,
    repo_path: &str,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<Vec<PullRequest>> {
    let ctx = github_ctx(host, auth, insecure)?;
    let base = github_api_base(host);
    let (val, _) = ctx.get(
        &format!("{base}/repos/{repo_path}/pulls?state=open&per_page={PR_LIST_PAGE}&page=1"),
        true,
    )?;
    parse_list(&val, "GitHub pulls", |v| parse_github_shape(v, host, repo_path))
}

pub fn github_get(
    host: &str,
    repo_path: &str,
    number: u64,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<PullRequest> {
    let ctx = github_ctx(host, auth, insecure)?;
    let base = github_api_base(host);
    let (val, _) = ctx.get(&format!("{base}/repos/{repo_path}/pulls/{number}"), true)?;
    parse_github_shape(&val, host, repo_path)
}

pub fn github_current(
    host: &str,
    repo_path: &str,
    branch: &str,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<Option<PullRequest>> {
    let ctx = github_ctx(host, auth, insecure)?;
    let base = github_api_base(host);
    let owner = repo_path.split('/').next().unwrap_or("");
    let (val, _) = ctx.get(
        &format!(
            "{base}/repos/{repo_path}/pulls?state=open&per_page=100&head={}%3A{}",
            urlencode(owner),
            urlencode(branch)
        ),
        true,
    )?;
    let prs = parse_list(&val, "GitHub pulls", |v| parse_github_shape(v, host, repo_path))?;
    Ok(pick_current(prs, branch))
}

/// `(failed, pending, total, partial)` from check-runs pages.
fn count_check_runs(pages: &[Value]) -> (u64, u64, u64, bool) {
    let mut failed = 0;
    let mut pending = 0;
    let mut seen = 0u64;
    let mut total = 0u64;
    for page in pages {
        total = total.max(page.get("total_count").and_then(Value::as_u64).unwrap_or(0));
        for run in page
            .get("check_runs")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[])
        {
            seen += 1;
            if run.get("status").and_then(Value::as_str) != Some("completed") {
                pending += 1;
            } else if !matches!(
                run.get("conclusion").and_then(Value::as_str),
                Some("success") | Some("neutral") | Some("skipped")
            ) {
                // Includes a conclusion added after this was written: don't call
                // something green that GitHub didn't.
                failed += 1;
            }
        }
    }
    (failed, pending, total.max(seen), seen < total)
}

fn github_aggregate(runs: Option<&[Value]>, status: Option<&Value>, sha: &str) -> PrChecks {
    let (run_failed, run_pending, run_total, run_partial) =
        runs.map(count_check_runs).unwrap_or((0, 0, 0, true));
    let (st_failed, st_pending, st_total) = status.map(count_statuses).unwrap_or((0, 0, 0));
    let failed = run_failed + st_failed;
    let pending = run_pending + st_pending;
    let total = run_total + st_total;
    // Either source unread means "all green" isn't known: a token can hold one
    // permission and not the other, and the unread side may hold a failure. What
    // was read still counts, so a known failure or pending result stands.
    let partial = run_partial || status.is_none();
    PrChecks {
        state: state_from_counts(failed, pending, total, partial),
        total,
        failed,
        sha: sha.to_string(),
    }
}

pub fn github_checks(
    host: &str,
    repo_path: &str,
    sha: &str,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<PrChecks> {
    let ctx = github_ctx(host, auth, insecure)?;
    let base = github_api_base(host);
    let sha = checked_sha(sha)?;

    let fetch_runs = || -> AppResult<Vec<Value>> {
        let mut pages = Vec::new();
        for page in 1..=GITHUB_CHECK_PAGES {
            let (val, _) = ctx.get(
                &format!(
                    "{base}/repos/{repo_path}/commits/{sha}/check-runs?per_page=100&page={page}"
                ),
                true,
            )?;
            pages.push(val);
            let (_, _, total, partial) = count_check_runs(&pages);
            if !partial || total == 0 {
                break;
            }
        }
        Ok(pages)
    };
    let runs = fetch_runs();
    let status = ctx
        .get(
            &format!("{base}/repos/{repo_path}/commits/{sha}/status?per_page=100"),
            true,
        )
        .map(|(v, _)| v);

    // Fine-grained tokens can hold one permission and not the other, so one 403
    // leaves half an answer. Quota and dead credentials have to get out.
    match (runs, status) {
        (Err(e), _) | (_, Err(e)) if is_fatal(&e) => Err(e),
        (Ok(r), Ok(s)) => Ok(github_aggregate(Some(&r), Some(&s), sha)),
        (Ok(r), Err(_)) => Ok(github_aggregate(Some(&r), None, sha)),
        (Err(_), Ok(s)) => Ok(github_aggregate(None, Some(&s), sha)),
        (Err(e), Err(_)) => Err(e),
    }
}

fn is_fatal(e: &AppError) -> bool {
    matches!(
        e,
        AppError::RateLimited { .. }
            | AppError::ApiAuth {
                hint: AuthHint::BadCredentials,
                ..
            }
    )
}

pub fn github_create(
    host: &str,
    repo_path: &str,
    new: &NewPr<'_>,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<PullRequest> {
    let ctx = github_ctx(host, auth, insecure)?;
    let base = github_api_base(host);
    let created = ctx.post(
        &format!("{base}/repos/{repo_path}/pulls"),
        &json!({ "title": new.title, "body": new.body, "head": new.head, "base": new.base }),
    )?;
    parse_github_shape(&created, host, repo_path)
}

// -- GitLab ------------------------------------------------------------------

fn gitlab_ctx<'a>(host: &'a str, auth: &AuthSecret, insecure: bool) -> AppResult<Ctx<'a>> {
    let header = gitlab_auth_header(auth)?;
    Ok(Ctx {
        host,
        scope: scope_for(host, auth),
        headers: vec![header],
        insecure,
    })
}

fn gitlab_project(host: &str, repo_path: &str) -> String {
    format!(
        "https://{}/api/v4/projects/{}",
        host.trim_matches('/'),
        urlencode(repo_path)
    )
}

pub fn gitlab_list(
    host: &str,
    repo_path: &str,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<Vec<PullRequest>> {
    let ctx = gitlab_ctx(host, auth, insecure)?;
    let (val, _) = ctx.get(
        &format!(
            "{}/merge_requests?state=opened&per_page={PR_LIST_PAGE}&page=1",
            gitlab_project(host, repo_path)
        ),
        false,
    )?;
    parse_list(&val, "GitLab merge_requests", |v| parse_gitlab_mr(v, host))
}

pub fn gitlab_get(
    host: &str,
    repo_path: &str,
    iid: u64,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<PullRequest> {
    let ctx = gitlab_ctx(host, auth, insecure)?;
    let (val, _) = ctx.get(
        &format!("{}/merge_requests/{iid}", gitlab_project(host, repo_path)),
        false,
    )?;
    parse_gitlab_mr(&val, host)
}

pub fn gitlab_current(
    host: &str,
    repo_path: &str,
    branch: &str,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<Option<PullRequest>> {
    let ctx = gitlab_ctx(host, auth, insecure)?;
    let (val, _) = ctx.get(
        &format!(
            "{}/merge_requests?state=opened&per_page=100&source_branch={}",
            gitlab_project(host, repo_path),
            urlencode(branch)
        ),
        false,
    )?;
    let prs = parse_list(&val, "GitLab merge_requests", |v| parse_gitlab_mr(v, host))?;
    Ok(pick_current(prs, branch))
}

/// GitLab's status vocabulary. Terminal-but-not-green states (`manual`,
/// `skipped`) are `Unknown` rather than success, and also stop the polling, since
/// no amount of waiting moves them.
fn gitlab_pipeline_checks(mr: &Value) -> PrChecks {
    let pipeline = mr.get("head_pipeline").filter(|p| !p.is_null());
    let sha = pipeline
        .and_then(|p| str_at(p, "/sha"))
        .or_else(|| str_at(mr, "/sha"))
        .unwrap_or("")
        .to_string();
    let Some(status) = pipeline.and_then(|p| str_at(p, "/status")) else {
        return PrChecks {
            state: ChecksState::None,
            total: 0,
            failed: 0,
            sha,
        };
    };
    let (state, failed) = match status {
        "success" => (ChecksState::Success, 0),
        "failed" | "canceled" => (ChecksState::Failure, 1),
        "created" | "waiting_for_resource" | "preparing" | "waiting_for_callback" | "pending"
        | "running" | "canceling" | "scheduled" => (ChecksState::Pending, 0),
        _ => (ChecksState::Unknown, 0),
    };
    PrChecks {
        state,
        total: 1,
        failed,
        sha,
    }
}

pub fn gitlab_checks(
    host: &str,
    repo_path: &str,
    iid: u64,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<PrChecks> {
    let ctx = gitlab_ctx(host, auth, insecure)?;
    let (val, _) = ctx.get(
        &format!("{}/merge_requests/{iid}", gitlab_project(host, repo_path)),
        false,
    )?;
    Ok(gitlab_pipeline_checks(&val))
}

pub fn gitlab_create(
    host: &str,
    repo_path: &str,
    new: &NewPr<'_>,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<PullRequest> {
    let ctx = gitlab_ctx(host, auth, insecure)?;
    let created = ctx.post(
        &format!("{}/merge_requests", gitlab_project(host, repo_path)),
        &json!({
            "title": new.title,
            "description": new.body,
            "source_branch": new.head,
            "target_branch": new.base,
        }),
    )?;
    parse_gitlab_mr(&created, host)
}

// -- Forgejo / Gitea ---------------------------------------------------------

fn gitea_ctx<'a>(host: &'a str, auth: &AuthSecret, insecure: bool) -> Ctx<'a> {
    Ctx {
        host,
        scope: scope_for(host, auth),
        headers: vec![("Authorization".into(), gitea_auth_header(auth))],
        insecure,
    }
}

fn gitea_repo(host: &str, repo_path: &str) -> String {
    format!(
        "https://{}/api/v1/repos/{repo_path}",
        host.trim_matches('/')
    )
}

pub fn gitea_list(
    host: &str,
    repo_path: &str,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<Vec<PullRequest>> {
    let ctx = gitea_ctx(host, auth, insecure);
    let (val, _) = ctx.get(
        &format!(
            "{}/pulls?state=open&limit={PR_LIST_PAGE}&page=1",
            gitea_repo(host, repo_path)
        ),
        false,
    )?;
    parse_list(&val, "Forgejo pulls", |v| parse_github_shape(v, host, repo_path))
}

pub fn gitea_get(
    host: &str,
    repo_path: &str,
    number: u64,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<PullRequest> {
    let ctx = gitea_ctx(host, auth, insecure);
    let (val, _) = ctx.get(
        &format!("{}/pulls/{number}", gitea_repo(host, repo_path)),
        false,
    )?;
    parse_github_shape(&val, host, repo_path)
}

/// Client-side match, because the head filter can't be relied on: Forgejo's
/// current swagger has a `head` parameter, Gitea's has none. Sorted by recent
/// update so the branch being worked on is on an early page; a PR past the last
/// page searched reads as "no PR", which is why `recentupdate` matters.
///
/// A server may cap `limit` below what was asked, so a short page proves nothing.
/// `X-Total-Count` ends the walk when present; otherwise an empty page does.
pub fn gitea_current(
    host: &str,
    repo_path: &str,
    branch: &str,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<Option<PullRequest>> {
    let ctx = gitea_ctx(host, auth, insecure);
    let mut all = Vec::new();
    let mut seen = 0u64;
    for page in 1..=GITEA_CURRENT_PAGES {
        let (val, total) = ctx.get(
            &format!(
                "{}/pulls?state=open&sort=recentupdate&limit={GITEA_PAGE_SIZE}&page={page}",
                gitea_repo(host, repo_path)
            ),
            false,
        )?;
        let prs = parse_list(&val, "Forgejo pulls", |v| parse_github_shape(v, host, repo_path))?;
        if prs.is_empty() {
            break;
        }
        seen += prs.len() as u64;
        all.extend(prs);
        if total.is_some_and(|t| seen >= t) {
            break;
        }
    }
    Ok(pick_current(all, branch))
}

pub fn gitea_checks(
    host: &str,
    repo_path: &str,
    sha: &str,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<PrChecks> {
    let ctx = gitea_ctx(host, auth, insecure);
    let sha = checked_sha(sha)?;
    let (val, _) = ctx.get(
        &format!("{}/commits/{sha}/status?limit=50", gitea_repo(host, repo_path)),
        false,
    )?;
    Ok(gitea_aggregate(&val, sha))
}

fn gitea_aggregate(val: &Value, sha: &str) -> PrChecks {
    let (failed, pending, total) = count_statuses(val);
    PrChecks {
        state: state_from_counts(failed, pending, total, false),
        total,
        failed,
        sha: sha.to_string(),
    }
}

pub fn gitea_create(
    host: &str,
    repo_path: &str,
    new: &NewPr<'_>,
    auth: &AuthSecret,
    insecure: bool,
) -> AppResult<PullRequest> {
    let ctx = gitea_ctx(host, auth, insecure);
    let created = ctx.post(
        &format!("{}/pulls", gitea_repo(host, repo_path)),
        &json!({ "title": new.title, "body": new.body, "head": new.head, "base": new.base }),
    )?;
    parse_github_shape(&created, host, repo_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(status: u16, body: &str) -> Reply {
        Reply {
            status,
            body: body.to_string(),
            ..Reply::default()
        }
    }

    fn message(e: AppError) -> String {
        e.to_string()
    }

    fn github_pr(number: u64, head_repo: Value, head: &str) -> Value {
        json!({
            "number": number,
            "title": "Add thing",
            "html_url": format!("https://github.com/o/r/pull/{number}"),
            "state": "open",
            "draft": true,
            "user": { "login": "alice" },
            "head": { "ref": head, "sha": "abcdef1234567", "repo": head_repo },
            "base": { "ref": "main", "repo": { "full_name": "o/r" } },
        })
    }

    #[test]
    fn github_shape_parses_every_field() {
        let v = github_pr(7, json!({ "full_name": "o/r" }), "feat");
        let pr = parse_github_shape(&v, "github.com", "o/r").unwrap();
        assert_eq!(pr.number, 7);
        assert_eq!(pr.url.as_deref(), Some("https://github.com/o/r/pull/7"));
        assert!(pr.draft);
        assert!(!pr.is_fork);
        assert_eq!(pr.head_ref, "feat");
        assert_eq!(pr.base_ref, "main");
        assert_eq!(pr.author.as_deref(), Some("alice"));
    }

    #[test]
    fn a_deleted_fork_and_a_null_user_still_parse() {
        let mut v = github_pr(7, Value::Null, "feat");
        v["user"] = Value::Null;
        let pr = parse_github_shape(&v, "github.com", "o/r").unwrap();
        assert!(pr.is_fork);
        assert_eq!(pr.author, None);
    }

    #[test]
    fn a_renamed_repository_is_not_a_fork() {
        // Origin still says the old name; the API redirected to the new one.
        let mut v = github_pr(7, json!({ "full_name": "o/new" }), "feat");
        v["base"]["repo"]["full_name"] = json!("o/new");
        assert!(!parse_github_shape(&v, "github.com", "o/old").unwrap().is_fork);
    }

    #[test]
    fn a_same_named_fork_branch_is_not_the_current_pr() {
        let prs = vec![
            parse_github_shape(&github_pr(9, json!({"full_name": "evil/r"}), "feat"), "github.com", "o/r").unwrap(),
            parse_github_shape(&github_pr(3, json!({"full_name": "o/r"}), "feat"), "github.com", "o/r").unwrap(),
        ];
        assert_eq!(pick_current(prs, "feat").unwrap().number, 3);
    }

    #[test]
    fn several_open_prs_on_a_branch_show_the_newest() {
        let parse = |n| {
            parse_github_shape(&github_pr(n, json!({"full_name": "o/r"}), "feat"), "github.com", "o/r").unwrap()
        };
        assert_eq!(pick_current(vec![parse(3), parse(8), parse(5)], "feat").unwrap().number, 8);
        assert!(pick_current(vec![parse(3)], "other").is_none());
    }

    #[test]
    fn gitlab_shape_uses_iid_and_project_ids() {
        let v = json!({
            "id": 999, "iid": 12, "title": "T", "state": "opened", "draft": false,
            "web_url": "https://gitlab.com/g/s/r/-/merge_requests/12",
            "source_branch": "feat", "target_branch": "main", "sha": "abcdef1",
            "author": { "username": "bob" },
            "source_project_id": 4, "target_project_id": 4,
        });
        let pr = parse_gitlab_mr(&v, "gitlab.com").unwrap();
        assert_eq!(pr.number, 12);
        assert_eq!(pr.state, "open");
        assert!(!pr.is_fork);
        let mut fork = v.clone();
        fork["source_project_id"] = json!(5);
        assert!(parse_gitlab_mr(&fork, "gitlab.com").unwrap().is_fork);
    }

    #[test]
    fn forgejo_shape_parses_through_the_shared_parser() {
        let v = json!({
            "number": 2, "title": "T", "state": "open", "draft": false,
            "html_url": "https://codeberg.org/o/r/pulls/2",
            "user": { "login": "c" },
            "head": { "ref": "feat", "sha": "abcdef1", "label": "feat", "repo": { "full_name": "O/R" } },
            "base": { "ref": "main", "repo": { "full_name": "o/r" } },
        });
        let pr = parse_github_shape(&v, "codeberg.org", "o/r").unwrap();
        assert_eq!(pr.number, 2);
        assert!(!pr.is_fork, "full names compare case-insensitively");
    }

    #[test]
    fn a_url_off_the_repository_host_is_dropped() {
        let cases = [
            ("https://github.com/o/r/pull/1", true),
            ("http://github.com/o/r/pull/1", true),
            ("HTTPS://GITHUB.COM/o/r", true),
            ("https://github.com.evil.example/o/r", false),
            ("https://github.com@evil.example/o/r", false),
            ("https://evil.example/github.com", false),
            ("https://github.com:8443/o/r", false),
            ("javascript:alert(1)", false),
            ("file:///etc/passwd", false),
            ("https://github.com/o r", false),
            ("https://github.com\\@evil.example/", false),
        ];
        for (url, ok) in cases {
            assert_eq!(safe_web_url(url, "github.com").is_some(), ok, "{url}");
        }
    }

    #[test]
    fn repo_paths_that_could_redirect_a_token_are_refused() {
        let github = ProviderKind::GitHub;
        let gitlab = ProviderKind::GitLab;
        assert!(valid_repo_path(&github, "o/r.js"));
        assert!(valid_repo_path(&gitlab, "g/s/r"));
        assert!(!valid_repo_path(&github, "g/s/r"));
        assert!(!valid_repo_path(&github, "o/.."));
        assert!(!valid_repo_path(&github, "o/r?x=1"));
        assert!(!valid_repo_path(&gitlab, "g/%2e%2e/r"));
        assert!(!valid_repo_path(&github, "r"));
    }

    #[test]
    fn compare_urls_encode_branches() {
        let url = compare_url(&ProviderKind::GitHub, "https://github.com/o/r/", "feat/a b", "main");
        assert_eq!(
            url.as_deref(),
            Some("https://github.com/o/r/compare/main...feat/a%20b?expand=1")
        );
        let lab = compare_url(&ProviderKind::GitLab, "https://gitlab.com/o/r", "a&b", "main").unwrap();
        assert!(lab.contains("source_branch%5D=a%26b"));
        assert!(compare_url(&ProviderKind::Generic, "https://x/o/r", "a", "b").is_none());
    }

    #[test]
    fn status_304_is_not_modified_with_an_empty_body() {
        assert_eq!(
            classify(&reply(304, ""), Op::Read, "h", 0).unwrap(),
            Outcome::NotModified
        );
    }

    #[test]
    fn status_409_on_create_means_it_already_exists() {
        // GitLab's body, which names the existing MR.
        let r = reply(409, r#"{"message":["Another open merge request already exists for this source branch: !60"]}"#);
        let msg = message(classify(&r, Op::Create, "h", 0).unwrap_err());
        assert!(msg.contains("already exists"), "{msg}");
        assert!(msg.contains("!60"), "{msg}");
    }

    #[test]
    fn status_422_only_means_exists_when_it_says_so() {
        let dup = reply(422, r#"{"message":"Validation Failed","errors":[{"message":"A pull request already exists for o:feat."}]}"#);
        assert!(message(classify(&dup, Op::Create, "h", 0).unwrap_err()).contains("A pull request for this branch already exists"));
        let none = reply(422, r#"{"message":"Validation Failed","errors":[{"message":"No commits between main and feat"}]}"#);
        let msg = message(classify(&none, Op::Create, "h", 0).unwrap_err());
        assert!(msg.contains("No commits between"), "{msg}");
        assert!(!msg.contains("A pull request for this branch"), "{msg}");
    }

    #[test]
    fn status_429_honours_retry_after_and_falls_back() {
        let wait = |r: &Reply| match classify(r, Op::Read, "h", 1000).unwrap_err() {
            AppError::RateLimited { retry_after_secs } => retry_after_secs,
            other => panic!("{other}"),
        };
        let mut r = reply(429, "");
        assert_eq!(wait(&r), DEFAULT_WAIT_SECS);
        r.retry_after = Some("90".into());
        assert_eq!(wait(&r), 90);
        // An HTTP-date isn't a number of seconds; don't guess at it.
        r.retry_after = Some("Wed, 21 Oct 2026 07:28:00 GMT".into());
        assert_eq!(wait(&r), DEFAULT_WAIT_SECS);
        r.retry_after = Some("999999".into());
        assert_eq!(wait(&r), MAX_WAIT_SECS);
    }

    #[test]
    fn a_403_is_a_rate_limit_only_with_a_signal() {
        let mut quota = reply(403, "");
        quota.remaining = Some("0".into());
        quota.reset = Some("1120".into());
        assert!(matches!(
            classify(&quota, Op::Read, "h", 1000).unwrap_err(),
            AppError::RateLimited { retry_after_secs: 120 }
        ));
        assert!(matches!(
            classify(&reply(403, "Resource not accessible"), Op::Read, "h", 0).unwrap_err(),
            AppError::ApiAuth { hint: AuthHint::InsufficientScope, .. }
        ));
        assert!(matches!(
            classify(&reply(401, ""), Op::Read, "h", 0).unwrap_err(),
            AppError::ApiAuth { hint: AuthHint::BadCredentials, .. }
        ));
    }

    #[test]
    fn a_spent_quota_on_success_starts_the_cooldown() {
        let scope = "quota-test";
        let mut r = reply(200, "[]");
        r.remaining = Some("0".into());
        r.reset = Some("1060".into());
        note_quota(scope, &r, 1000);
        assert!(matches!(
            check_cooldown(scope, 1010).unwrap_err(),
            AppError::RateLimited { retry_after_secs: 50 }
        ));
        assert!(check_cooldown(scope, 1061).is_ok());
    }

    #[test]
    fn credentials_never_share_a_scope() {
        let a = AuthSecret::Token { value: "one".into(), is_oauth: false };
        let b = AuthSecret::Token { value: "two".into(), is_oauth: false };
        assert_ne!(scope_for("h", &a), scope_for("h", &b));
        assert!(!scope_for("h", &a).contains("one"));
    }

    #[test]
    fn github_with_no_ci_is_none_not_pending() {
        // The combined status endpoint answers "pending" for no statuses at all.
        let runs = vec![json!({ "total_count": 0, "check_runs": [] })];
        let status = json!({ "state": "pending", "total_count": 0, "statuses": [] });
        let c = github_aggregate(Some(&runs), Some(&status), "abcdef1");
        assert_eq!(c.state, ChecksState::None);
        assert_eq!(c.total, 0);
    }

    #[test]
    fn github_aggregate_merges_both_systems() {
        let runs = vec![json!({ "total_count": 3, "check_runs": [
            { "status": "completed", "conclusion": "success" },
            { "status": "completed", "conclusion": "skipped" },
            { "status": "in_progress", "conclusion": null },
        ]})];
        let ok = json!({ "state": "success", "total_count": 1, "statuses": [{ "state": "success" }] });
        let c = github_aggregate(Some(&runs), Some(&ok), "abcdef1");
        assert_eq!((c.state, c.total, c.failed), (ChecksState::Pending, 4, 0));

        let bad = json!({ "state": "failure", "total_count": 1, "statuses": [{ "state": "error" }] });
        let c = github_aggregate(Some(&runs), Some(&bad), "abcdef1");
        assert_eq!((c.state, c.failed), (ChecksState::Failure, 1));

        let done = vec![json!({ "total_count": 1, "check_runs": [
            { "status": "completed", "conclusion": "timed_out" },
        ]})];
        assert_eq!(github_aggregate(Some(&done), None, "abcdef1").state, ChecksState::Failure);
    }

    #[test]
    fn checks_github_didnt_fully_show_are_never_success() {
        // More runs than were read, all of them green.
        let runs = vec![json!({ "total_count": 400, "check_runs": [
            { "status": "completed", "conclusion": "success" },
        ]})];
        assert_eq!(github_aggregate(Some(&runs), None, "abcdef1").state, ChecksState::Unknown);
        // Check runs unreadable and one good status.
        let ok = json!({ "state": "success", "total_count": 1, "statuses": [{ "state": "success" }] });
        assert_eq!(github_aggregate(None, Some(&ok), "abcdef1").state, ChecksState::Unknown);
    }

    #[test]
    fn unreadable_statuses_are_not_success_but_keep_what_was_read() {
        let of = |run: Value| {
            let runs = vec![json!({ "total_count": 1, "check_runs": [run] })];
            github_aggregate(Some(&runs), None, "abcdef1").state
        };
        assert_eq!(
            of(json!({ "status": "completed", "conclusion": "success" })),
            ChecksState::Unknown
        );
        assert_eq!(
            of(json!({ "status": "completed", "conclusion": "failure" })),
            ChecksState::Failure
        );
        assert_eq!(
            of(json!({ "status": "in_progress", "conclusion": null })),
            ChecksState::Pending
        );
        // Nothing seen on the side that could be read isn't "no checks" either.
        let empty = vec![json!({ "total_count": 0, "check_runs": [] })];
        assert_eq!(github_aggregate(Some(&empty), None, "abcdef1").state, ChecksState::Unknown);
        // Check runs unreadable: known failures and pending statuses stand as well.
        let bad = json!({ "state": "failure", "total_count": 1, "statuses": [{ "state": "error" }] });
        assert_eq!(github_aggregate(None, Some(&bad), "abcdef1").state, ChecksState::Failure);
        let wait = json!({ "state": "pending", "total_count": 1, "statuses": [{ "state": "pending" }] });
        assert_eq!(github_aggregate(None, Some(&wait), "abcdef1").state, ChecksState::Pending);
    }

    #[test]
    fn status_state_catches_a_failure_beyond_the_returned_page() {
        let v = json!({ "state": "failure", "total_count": 80, "statuses": [{ "state": "success" }] });
        assert_eq!(count_statuses(&v), (1, 0, 80));
    }

    #[test]
    fn forgejo_states_aggregate() {
        let of = |v: Value| gitea_aggregate(&v, "abcdef1").state;
        assert_eq!(of(json!({ "state": "", "total_count": 0, "statuses": null })), ChecksState::None);
        assert_eq!(of(json!({ "state": "pending", "total_count": 0, "statuses": [] })), ChecksState::None);
        assert_eq!(of(json!({ "state": "warning", "total_count": 1, "statuses": [{ "state": "warning" }] })), ChecksState::Success);
        assert_eq!(of(json!({ "state": "error", "total_count": 1, "statuses": [{ "state": "error" }] })), ChecksState::Failure);
        assert_eq!(of(json!({ "state": "pending", "total_count": 1, "statuses": [{ "state": "pending" }] })), ChecksState::Pending);
    }

    #[test]
    fn gitlab_pipeline_states() {
        let of = |s: &str| {
            gitlab_pipeline_checks(&json!({ "sha": "abcdef1", "head_pipeline": { "status": s, "sha": "abcdef2" } }))
        };
        assert_eq!(of("success").state, ChecksState::Success);
        assert_eq!(of("failed").state, ChecksState::Failure);
        assert_eq!(of("canceled").failed, 1);
        assert_eq!(of("running").state, ChecksState::Pending);
        assert_eq!(of("manual").state, ChecksState::Unknown);
        assert_eq!(of("skipped").state, ChecksState::Unknown);
        assert_eq!(of("success").sha, "abcdef2");
        let none = gitlab_pipeline_checks(&json!({ "sha": "abcdef1", "head_pipeline": null }));
        assert_eq!((none.state, none.sha.as_str()), (ChecksState::None, "abcdef1"));
    }

    #[test]
    fn a_sha_from_an_api_must_look_like_one() {
        assert!(checked_sha("abcdef1").is_ok());
        assert!(checked_sha("../../user").is_err());
        assert!(checked_sha("abc").is_err());
    }
}
