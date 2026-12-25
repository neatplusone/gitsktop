/**
 * Cap a raster image's largest dimension. Workspace logos render at small
 * icon sizes (≤ 48px in WorkspaceRail, ≤ 96px in the Sidebar header), so
 * keeping multi-megapixel JPEGs in `config.json` just inflates the file
 * for no visual gain. 256px on the longest edge is comfortably larger
 * than the biggest place we render and stays sharp on Hi-DPI displays.
 */
const MAX_DIMENSION = 256;

/**
 * Best-effort image downscaler used before persisting workspace logos.
 * - SVGs pass through untouched (they're already vector + tiny).
 * - Images already ≤ MAX_DIMENSION on both axes pass through untouched.
 * - Other formats are rasterized to PNG so transparency is preserved
 *   (logos that started as JPEGs lose nothing meaningful at 256px).
 *
 * Returns the original data URL unchanged on any failure — the logo
 * upload should still succeed even if the browser can't decode the file.
 */
export async function downsizeImageDataUrl(dataUrl: string): Promise<string> {
  if (!dataUrl.startsWith("data:image/")) return dataUrl;
  if (dataUrl.startsWith("data:image/svg")) return dataUrl;

  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("image decode failed"));
      img.src = dataUrl;
    });

    if (img.width <= MAX_DIMENSION && img.height <= MAX_DIMENSION) {
      return dataUrl;
    }

    const scale = MAX_DIMENSION / Math.max(img.width, img.height);
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return dataUrl;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, w, h);
    return canvas.toDataURL("image/png");
  } catch {
    return dataUrl;
  }
}
