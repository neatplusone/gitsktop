import type { Identity, ProviderKind, Uuid } from "./types";

/// A signed-in account, resolved into the fields the per-account UI needs.
/// Shared by CloneDialog (repo-list tabs) and PublishDialog (which account to
/// publish under).
export interface AccountTab {
  identityId: Uuid;
  label: string;
  host: string;
  providerKind: ProviderKind;
  identity: Identity;
}

/// Build the per-account tabs from the identities list.
///
/// Disambiguation: when there's exactly one identity for a host, the tab
/// label is just `host` (e.g. `github.com`). When there are 2+, every tab
/// for that host gets `login@host` so the user can tell them apart.
export function buildAccountTabs(identities: Identity[]): AccountTab[] {
  const eligible = identities.filter((i) => {
    if (i.auth.kind === "token" || i.auth.kind === "user_pass") {
      return !!i.auth.host && !!i.auth.provider_kind;
    }
    return false;
  });

  const byHost = new Map<string, Identity[]>();
  for (const id of eligible) {
    const host =
      id.auth.kind === "token" || id.auth.kind === "user_pass"
        ? id.auth.host ?? ""
        : "";
    const list = byHost.get(host);
    if (list) list.push(id);
    else byHost.set(host, [id]);
  }

  const tabs: AccountTab[] = [];
  for (const [host, ids] of byHost) {
    const single = ids.length === 1;
    for (const id of ids) {
      const auth = id.auth;
      const providerKind: ProviderKind =
        auth.kind === "token" || auth.kind === "user_pass"
          ? (auth.provider_kind as ProviderKind)
          : "generic";
      const login =
        auth.kind === "token"
          ? auth.username_hint ?? ""
          : auth.kind === "user_pass"
            ? auth.username
            : "";
      const label = single
        ? host
        : `${login || id.display_name || "user"}@${host}`;
      tabs.push({
        identityId: id.id,
        label,
        host,
        providerKind,
        identity: id,
      });
    }
  }

  // Sort: cloud built-ins first (github → gitlab → forgejo/codeberg), then
  // self-hosted alphabetically. Inside a host group with multiple accounts,
  // preserve insertion order so the user's "primary" stays leftmost.
  const cloudRank = (host: string) => {
    if (host === "github.com") return 0;
    if (host === "gitlab.com") return 1;
    if (host === "codeberg.org") return 2;
    return 99;
  };
  tabs.sort((a, b) => {
    const r = cloudRank(a.host) - cloudRank(b.host);
    if (r !== 0) return r;
    return a.label.localeCompare(b.label);
  });
  return tabs;
}
