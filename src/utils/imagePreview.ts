/** What a preview compares. `spec` is the new side: `WORK`, `INDEX` or a revision.
 * `beforeSpec` is the old side; omitted, it's whatever `spec` is diffed against. */
export interface ImageSpecs {
  spec: string;
  beforeSpec?: string;
}

/** The old side of each kind of diff. Not always HEAD: with committed A, staged B
 * and C on disk, the unstaged diff is B to C, and comparing C to A would show a
 * change the diff beside it doesn't contain. */
export function beforeSpecFor({ spec, beforeSpec }: ImageSpecs): string {
  if (beforeSpec) return beforeSpec;
  if (spec === "WORK") return "INDEX";
  if (spec === "INDEX") return "HEAD";
  return `${spec}^`;
}

export interface ImageEndpoint {
  spec: string;
  path: string;
}

export function imageEndpoints(
  specs: ImageSpecs,
  file: { path: string; old_path: string | null; status: string }
): { before: ImageEndpoint | null; after: ImageEndpoint | null } {
  return {
    before:
      file.status === "added"
        ? null
        : { spec: beforeSpecFor(specs), path: file.old_path ?? file.path },
    after: file.status === "deleted" ? null : { spec: specs.spec, path: file.path },
  };
}

export interface ImageSize {
  width: number;
  height: number;
}

export interface StackGeometry {
  /** Canvas width in pixels, and its aspect ratio. */
  width: number;
  aspectRatio: string;
  /** Each image's width as a percentage of the canvas. */
  beforePct: number;
  afterPct: number;
}

/** One scale for both images, so a pixel in one lands on the same pixel in the
 * other even when their sizes differ. Scaling each to fit on its own would make
 * every overlay mode lie. Null until both have reported a real size. */
export function stackGeometry(
  before: ImageSize | null,
  after: ImageSize | null,
  maxHeight: number
): StackGeometry | null {
  if (!before || !after) return null;
  const w = Math.max(before.width, after.width);
  const h = Math.max(before.height, after.height);
  if (w <= 0 || h <= 0) return null;
  return {
    width: w * Math.min(1, maxHeight / h),
    aspectRatio: `${w} / ${h}`,
    beforePct: (before.width / w) * 100,
    afterPct: (after.width / w) * 100,
  };
}
