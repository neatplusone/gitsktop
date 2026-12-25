// Which OAuth app holds a token. Orgs approve apps one at a time, so this decides
// whether a push is allowed, and it's otherwise invisible.

const WELL_KNOWN: Record<string, string> = {
  b895675a4e2cf54d5c6c: "git-credential-oauth",
  "a4792ccc-144e-407e-86c9-5e7d8d9c3269": "git-credential-oauth",
  "e90ee53c-94e2-48ac-9358-a874fb9e0662": "git-credential-manager",
};

export function oauthAppLabel(clientId: string, isOverride = false): string {
  return WELL_KNOWN[clientId] ?? (isOverride ? "your custom app" : "Gitsktop's app");
}

/** GitHub's page for reviewing an app's org access. Web forms only: no id, general list. */
export function githubAppAccessUrl(host: string, clientId?: string | null): string {
  return clientId
    ? `https://${host}/settings/connections/applications/${encodeURIComponent(clientId)}`
    : `https://${host}/settings/applications`;
}

/** An https remote as its browsable address, without credentials. Null for anything else. */
export function repoWebUrl(remoteUrl: string | null): string | null {
  if (!remoteUrl) return null;
  const m = /^https?:\/\/(?:[^/@]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/i.exec(remoteUrl.trim());
  return m ? `https://${m[1]}/${m[2]}` : null;
}
