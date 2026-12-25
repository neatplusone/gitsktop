/**
 * Did this push fail because the remote says the repository isn't there?
 *
 * Forges answer "not found" both for a repository that doesn't exist and for a
 * private one the account can't see, so a match means "offer to create it and
 * word the offer carefully", never "it definitely doesn't exist".
 */
const MISSING_PATTERNS = [
  /repository '[^']*' not found/i, // git over http(s)
  /(?:remote|error):\s*repository not found/i, // GitHub, http(s) and ssh
  /project you were looking for could not be found/i, // GitLab
  /repository does not exist/i, // Forgejo / Gitea
];

/** A credential failure can mention the repository too, and creating one would
 *  not fix it. */
const AUTH_PATTERN = /authentication failed|http(?:\/2)? ?40[13]|invalid username or/i;

export function isRemoteRepoMissing(raw: string): boolean {
  if (AUTH_PATTERN.test(raw)) return false;
  return MISSING_PATTERNS.some((p) => p.test(raw));
}
