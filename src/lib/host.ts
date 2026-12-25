/// Normalise a user-pasted host string.
///
/// Accepts `https://host/anything`, `host`, `host:443`. Returns `null` for
/// anything that doesn't look like a TLD-y hostname (rejects `localhost`,
/// `127.0.0.1` etc. by design — those don't host any public-API forges).
export function normalizeHost(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  let host = trimmed.replace(/^https?:\/\//i, "");
  host = host.replace(/\/.*$/, "");
  host = host.replace(/:.*$/, "");
  if (!/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(host)) return null;
  return host.toLowerCase();
}
