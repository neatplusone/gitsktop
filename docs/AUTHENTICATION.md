# Authentication & OAuth setup

This document describes, per git-hosting platform, exactly what is required to
sign in to Gitsktop: which OAuth `client_id` you need (if any), the OAuth scopes
requested, the redirect/callback URL you must register, and whether Personal
Access Tokens (PAT) and username+password are also supported.

All values here are taken from the code and cited so the doc can be re-verified
against the source (see [Source of truth](#source-of-truth) at the end).

---

## Supported auth methods

Gitsktop supports three sign-in methods, depending on the host:

| Method | What it is | Notes |
|---|---|---|
| **OAuth (PKCE)** | Browser-based sign-in. Opens the host's authorize page, captures the callback on a local loopback listener, exchanges the code for a token. | All OAuth providers use PKCE (S256). `client_secret` is optional. |
| **Personal Access Token (PAT)** | Paste a token you generated in the host's settings. | Supported on GitHub, GitLab, Gitea/Forgejo/Codeberg. |
| **Username + password** | Basic auth. | Only Gitea/Forgejo/Codeberg. GitHub and GitLab have removed it. |

### How OAuth `client_id` is resolved

For OAuth, Gitsktop needs an OAuth application's `client_id` for the host. It is
resolved in this order (a **Bring-Your-Own (BYO) override always wins** over a
baked-in default):

1. **BYO override** — entered in the app under OAuth overrides, stored per host
   in `config.json`. The optional `client_secret` is kept in the system keyring.
2. **Baked-in default** — compiled in via an environment variable at build time
   (and, for Codeberg only, a hardcoded public id).

If neither exists for a host, you **must** register your own OAuth application
and add it as a BYO override.

---

## The callback (redirect) URL — read this first

This is the single most common cause of OAuth failures.

The callback always has the form:

```
http://127.0.0.1:<port>/callback
```

There are **two port behaviours**:

| Host | Port | Redirect URI to register |
|---|---|---|
| **GitHub / GitHub Enterprise** | **Fixed: `43117`** | `http://127.0.0.1:43117/callback` (exact) |
| **GitLab, Gitea, Forgejo, Codeberg** | Kernel-assigned (random each sign-in) | `http://127.0.0.1/callback` — relies on the RFC 8252 §7.3 loopback wildcard |

- **GitHub does NOT honour the loopback wildcard**, so the port is pinned to
  `43117` and you must register that exact redirect URI. If `43117` is in use by
  another process, sign-in will fail to bind.
- **GitLab / Forgejo / Gitea honour the loopback wildcard**, so any local port is
  accepted as long as the app is registered as a **public / native
  (non-confidential)** application. If you register it as confidential, the
  loopback-port wildcard does not apply and the redirect will be rejected.

Register OAuth apps as **public / native** wherever the host offers the choice —
PKCE means no `client_secret` is required.

---

## GitHub & GitHub Enterprise

### OAuth

| | github.com | GitHub Enterprise (GHES) |
|---|---|---|
| `client_id` | Build-time `GITSKTOP_GITHUB_OAUTH_CLIENT_ID`, else **BYO required** | **BYO required** |
| Scopes | `repo`, `read:user`, `user:email` | same |
| Authorize URL | `https://github.com/login/oauth/authorize` | `https://<host>/login/oauth/authorize` |
| Token URL | `https://github.com/login/oauth/access_token` | `https://<host>/login/oauth/access_token` |
| Redirect URI | `http://127.0.0.1:43117/callback` (exact) | `http://127.0.0.1:43117/callback` (exact) |
| PKCE | Yes (S256) | Yes (S256) |
| `client_secret` | Optional | Optional |
| Token expiry | Does not expire by default | Same |

**Registering an OAuth app:** GitHub → *Settings → Developer settings → OAuth
Apps → New OAuth App* (or *GitHub Apps* is not used here). Set the
**Authorization callback URL** to `http://127.0.0.1:43117/callback`. Copy the
Client ID into Gitsktop's OAuth override for the host. A client secret is
optional; leave it blank for a pure PKCE flow.

### Other methods

- **PAT:** Supported. Use a token (classic or fine-grained) with at least the
  scopes above. Sent as `Authorization: Bearer`.
- **Username + password:** Not supported — GitHub removed it.

---

## GitLab (gitlab.com & self-hosted)

### OAuth

| | gitlab.com | Self-hosted GitLab |
|---|---|---|
| `client_id` | Build-time `GITSKTOP_GITLAB_OAUTH_CLIENT_ID`, else **BYO required** | **BYO required** |
| Scopes | `api`, `read_user`, `read_repository`, `write_repository` | same |
| Authorize URL | `https://gitlab.com/oauth/authorize` | `https://<host>/oauth/authorize` |
| Token URL | `https://gitlab.com/oauth/token` | `https://<host>/oauth/token` |
| Redirect URI | `http://127.0.0.1/callback` (loopback wildcard) | same |
| PKCE | Yes (S256) | Yes (S256) |
| `client_secret` | Optional | Optional |
| Token refresh | Yes — rotating refresh token | Same |

**Registering an OAuth app:** GitLab → *Settings → Applications* (User, Group, or
Admin → Applications). Set the **Redirect URI** to `http://127.0.0.1/callback`,
leave **Confidential** unchecked (public/native), and **tick all four scope
checkboxes**: `api`, `read_user`, `read_repository`, `write_repository`. Copy the
Application ID into Gitsktop as the `client_id`.

> ⚠️ If any of the four scopes is left unchecked, GitLab returns
> **"The requested scope is invalid, unknown, or malformed."** See
> [Troubleshooting](#troubleshooting).

### Other methods

- **PAT:** Supported. Create a token with `api`, `read_repository`,
  `write_repository`. Sent as `PRIVATE-TOKEN`.
- **Username + password:** Not supported — GitLab dropped basic auth.

---

## Gitea, Forgejo & Codeberg

These three share one implementation (Codeberg is a Forgejo instance).

### OAuth

| | Codeberg | Forgejo / Gitea (other instances) |
|---|---|---|
| `client_id` | **Hardcoded public id** `43961cc5-6ece-400d-8044-ff636b3abca0` (override via `GITSKTOP_CODEBERG_OAUTH_CLIENT_ID`) | **BYO required** |
| Scopes | None (empty = user-level access) | None |
| Authorize URL | `https://codeberg.org/login/oauth/authorize` | `https://<host>/login/oauth/authorize` |
| Token URL | `https://codeberg.org/login/oauth/access_token` | `https://<host>/login/oauth/access_token` |
| Redirect URI | `http://127.0.0.1/callback` (loopback wildcard) | same |
| PKCE | Yes (S256) | Yes (S256) |
| `client_secret` | Optional | Optional |
| Token refresh | Yes — rotating refresh token | Same |

**Codeberg works out of the box** — the public PKCE client is built in, so no
registration is needed unless you want to use your own app.

**Registering an OAuth app (other Gitea/Forgejo):** *Settings → Applications →
Manage OAuth2 Applications*. Set the **Redirect URI** to
`http://127.0.0.1/callback`. Forgejo/Gitea OAuth apps don't take scope
checkboxes — the token is user-equivalent. Copy the Client ID into Gitsktop.

### Other methods

- **PAT:** Supported. Sent as `Authorization: token <token>`.
- **Username + password:** Supported (HTTP Basic). Useful for instances without
  OAuth configured.

---

## Bitbucket & "Generic" hosts

- **OAuth:** Not supported.
- **PAT:** Not implemented — sign-in returns "PAT sign-in is not implemented yet."
- **Username + password:** Not supported.

These are placeholders; use SSH or system git credential helpers for these hosts
for now.

---

## Summary support matrix

| Provider | OAuth | PKCE | Callback port | Default `client_id` | BYO override | OAuth scopes | Token refresh | PAT | User+pass |
|---|---|---|---|---|---|---|---|---|---|
| github.com | ✓ | ✓ | 43117 (fixed) | env `GITSKTOP_GITHUB_OAUTH_CLIENT_ID` | ✓ | `repo`, `read:user`, `user:email` | — (no expiry) | ✓ | ✗ |
| GitHub Enterprise | ✓ | ✓ | 43117 (fixed) | none (BYO) | ✓ | same | — | ✓ | ✗ |
| gitlab.com | ✓ | ✓ | dynamic | env `GITSKTOP_GITLAB_OAUTH_CLIENT_ID` | ✓ | `api`, `read_user`, `read_repository`, `write_repository` | ✓ rotating | ✓ | ✗ |
| Self-hosted GitLab | ✓ | ✓ | dynamic | none (BYO) | ✓ | same | ✓ rotating | ✓ | ✗ |
| Codeberg | ✓ | ✓ | dynamic | hardcoded public id | ✓ | none | ✓ rotating | ✓ | ✓ |
| Gitea (other) | ✓ | ✓ | dynamic | none (BYO) | ✓ | none | ✓ rotating | ✓ | ✓ |
| Forgejo (other) | ✓ | ✓ | dynamic | none (BYO) | ✓ | none | ✓ rotating | ✓ | ✓ |
| Bitbucket | ✗ | — | — | — | — | — | — | ✗ | ✗ |
| Generic | ✗ | — | — | — | — | — | — | ✗ | ✗ |

---

## Troubleshooting

**"The requested scope is invalid, unknown, or malformed." (GitLab)**
The OAuth application's enabled scopes are not a superset of what Gitsktop
requests. Open *Settings → Applications*, edit the app, and ensure all four of
`api`, `read_user`, `read_repository`, `write_repository` are checked. Also
confirm the app is **not** marked Confidential (public/native is required for the
loopback redirect).

**Redirect URI mismatch / "redirect_uri is not registered."**
- GitHub: the registered callback must be exactly `http://127.0.0.1:43117/callback`.
- GitLab/Forgejo/Gitea: register `http://127.0.0.1/callback` and make the app
  public/native so the random loopback port is accepted.

**Sign-in window opens but never completes / "address already in use."**
GitHub's fixed port `43117` is occupied by another process. Free it and retry.

**Token saved, then "No matching entry found in secure storage" on restart.**
A system keyring (gnome-keyring / kwallet / Keychain) issue, not OAuth. See
the keyring notes in `docs/DEVELOPMENT.md` (§ pitfalls 7 and 7a) — typically the Login
keyring is missing/locked. Verify with
`secret-tool search service gitsktop`.

**"PAT sign-in is not implemented yet." (Bitbucket / Generic)**
Expected — these hosts have no API integration yet. Use SSH or system git
credential helpers.

---

## Source of truth

These facts are extracted from the code below. Re-verify here when the code
changes:

- `src-tauri/src/provider.rs` — `oauth_config()` per provider (scopes,
  authorize/token URLs, `fixed_redirect_port`, default `client_id`), API auth
  headers, and supported methods.
  - GitHub: lines ~304–328 (config), 318–322 (scopes), 328 (port 43117).
  - GitLab: lines ~617–633 (config), 627–632 (scopes).
  - Gitea/Forgejo/Codeberg: lines ~1016–1033 (config), 1020–1021 (Codeberg id).
  - Bitbucket/Generic: lines 251–252 (`UnsupportedApi`).
- `src-tauri/src/commands/oauth.rs` — `build_authorize_url` (~666), PKCE S256
  (~113–118), redirect URI `http://127.0.0.1:<port>/callback` (~129), BYO
  override resolution (~87–110).
- `src-tauri/src/oauth_listener.rs` — fixed vs kernel-assigned callback port.
- `src/components/OAuthOverridesPane/OAuthOverridesPane.tsx` — `redirectUriFor`,
  the in-app hint that must stay in sync with `fixed_redirect_port`.
