/**
 * How much to shrink a drag image so it appears at its CSS size.
 *
 * WebKitGTK hands GTK the drag bitmap in device pixels without setting a device
 * scale on the surface, so GTK reads those pixels as logical ones and the ghost
 * comes out `devicePixelRatio` times too big. WebView2 and WKWebView honour the
 * ratio themselves, so compensating there would make the ghost too small.
 */
export function dragGhostZoom(platform: string, dpr: number): number {
  if (!/linux/i.test(platform) || !(dpr > 0)) return 1;
  return 1 / dpr;
}

/**
 * Use `node` as the drag image, at the size it would have on the page. Call from
 * `dragstart`; `node` must not already be in the document.
 *
 * In the viewport, behind the app, rather than off-screen: engines may not
 * snapshot an element outside it. The snapshot is taken as soon as `dragstart`
 * returns, so the node only has to survive until the next task.
 */
export function setDragGhost(
  dataTransfer: DataTransfer,
  node: HTMLElement,
  hotspotX: number,
  hotspotY: number
): void {
  Object.assign(node.style, {
    position: "fixed",
    left: "0",
    top: "0",
    zIndex: "-1",
    pointerEvents: "none",
    zoom: String(dragGhostZoom(navigator.platform, window.devicePixelRatio)),
  });
  document.body.appendChild(node);
  dataTransfer.setDragImage(node, hotspotX, hotspotY);
  setTimeout(() => node.remove(), 0);
}
