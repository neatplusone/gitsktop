/** Did a pull fail because the branch it tracks no longer exists on the remote?
 *  This is git's wording for that (checked by a real-git test), and it's a state
 *  with a real next step, so it gets a dialog rather than the failure banner. */
export function isUpstreamGoneError(message: string): boolean {
  return /no such ref was fetched/i.test(message);
}
