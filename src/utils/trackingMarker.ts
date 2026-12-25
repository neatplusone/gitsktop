/**
 * The branch row's tracking marker. These sentences describe the local
 * branch's tracking configuration and nothing else: a branch pushed without
 * `-u` has no upstream configured and can still exist on the remote, so
 * neither one may claim the branch is unpublished.
 */
export function trackingMarker(branch: {
  upstream: string | null;
  upstream_gone: boolean;
}): { gone: boolean; title: string } | null {
  if (!branch.upstream) {
    return { gone: false, title: "No upstream configured" };
  }
  if (branch.upstream_gone) {
    return { gone: true, title: "Upstream tracking branch is missing" };
  }
  return null;
}
