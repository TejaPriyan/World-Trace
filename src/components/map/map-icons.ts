/**
 * The marker shapes the map uses, drawn at runtime on a canvas, so there is no image file to ship or license.
 * They are drawn white on transparent and registered as "SDF" images, which lets the map colour each marker from its
 * data and crisp dark halo (a live-video camera and a snapshot camera have distinct shapes as well as colours).
 */
export const ICON_PX = 64;

type Draw = (ctx: CanvasRenderingContext2D) => void;

function make(draw: Draw): ImageData | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = ICON_PX;
  canvas.height = ICON_PX;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#ffffff';
  draw(ctx);
  return ctx.getImageData(0, 0, ICON_PX, ICON_PX);
}

function polygon(ctx: CanvasRenderingContext2D, pts: readonly (readonly [number, number])[]): void {
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
  ctx.closePath();
  ctx.fill();
}

function cutout(ctx: CanvasRenderingContext2D, draw: Draw): void {
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.fillStyle = '#ffffff';
  draw(ctx);
  ctx.restore();
}

/**
 * Every directional shape points up (north) with >= 6 px border margin so SDF halo generation never clips.
 * Existing icon names (`wt-plane`, `wt-ship`, `wt-dot`, `wt-camera`, `wt-airfield`) remain registered alongside the
 * specialised camera shapes (`wt-camera-live`, `wt-camera-snap`).
 */
export const ICON_DRAWINGS: Readonly<Record<string, Draw>> = {
  'wt-plane': (ctx) => {
    polygon(ctx, [
      [32, 6],
      [35.5, 16],
      [35.5, 22],
      [58, 37],
      [58, 41.5],
      [35.5, 34.5],
      [34.5, 48],
      [44, 55],
      [44, 58],
      [32, 54],
      [20, 58],
      [20, 55],
      [29.5, 48],
      [28.5, 34.5],
      [6, 41.5],
      [6, 37],
      [28.5, 22],
      [28.5, 16],
    ]);
  },
  'wt-ship': (ctx) => {
    polygon(ctx, [
      [32, 6],
      [45.5, 20],
      [47, 36],
      [43.5, 57],
      [20.5, 57],
      [17, 36],
      [18.5, 20],
    ]);
    cutout(ctx, () => {
      ctx.beginPath();
      ctx.roundRect(23, 35, 18, 9, 2.5);
      ctx.fill();
    });
  },
  'wt-dot': (ctx) => {
    ctx.beginPath();
    ctx.arc(32, 32, 14, 0, Math.PI * 2);
    ctx.fill();
  },
  'wt-camera-live': (ctx) => {
    ctx.beginPath();
    ctx.roundRect(7, 17, 33, 30, 6);
    ctx.fill();
    polygon(ctx, [
      [39, 26],
      [57, 18],
      [57, 46],
      [39, 38],
    ]);
    cutout(ctx, () => {
      polygon(ctx, [
        [18, 24],
        [30, 32],
        [18, 40],
      ]);
    });
  },
  'wt-camera-snap': (ctx) => {
    ctx.beginPath();
    ctx.roundRect(7, 20, 50, 30, 6);
    ctx.fill();
    polygon(ctx, [
      [21, 20],
      [25, 13],
      [39, 13],
      [43, 20],
    ]);
    cutout(ctx, () => {
      ctx.beginPath();
      ctx.arc(32, 35, 10, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.beginPath();
    ctx.arc(32, 35, 4.5, 0, Math.PI * 2);
    ctx.fill();
  },
  'wt-camera': (ctx) => {
    ctx.beginPath();
    ctx.roundRect(9, 19, 46, 28, 6);
    ctx.fill();
    ctx.beginPath();
    ctx.roundRect(23, 14, 18, 6, 2);
    ctx.fill();
    cutout(ctx, () => {
      ctx.beginPath();
      ctx.arc(32, 33, 7, 0, Math.PI * 2);
      ctx.fill();
    });
  },
  'wt-airfield': (ctx) => {
    polygon(ctx, [
      [32, 6],
      [58, 32],
      [32, 58],
      [6, 32],
    ]);
    cutout(ctx, () => {
      ctx.fillRect(29, 17, 6, 30);
      ctx.fillRect(17, 29, 30, 6);
    });
  },
  'wt-satellite': (ctx) => {
    // Central spacecraft bus rotated 45 deg
    ctx.save();
    ctx.translate(32, 32);
    ctx.rotate(Math.PI / 4);
    ctx.beginPath();
    ctx.roundRect(-8, -8, 16, 16, 3);
    ctx.fill();
    // Port & starboard solar arrays
    ctx.beginPath();
    ctx.roundRect(-26, -6, 14, 12, 2);
    ctx.roundRect(12, -6, 14, 12, 2);
    ctx.fill();
    // Struts & nadir dish
    ctx.fillRect(-13, -2, 6, 4);
    ctx.fillRect(7, -2, 6, 4);
    ctx.beginPath();
    ctx.roundRect(-2.5, 8, 5, 11, 2);
    ctx.fill();
    ctx.restore();
    cutout(ctx, () => {
      ctx.beginPath();
      ctx.arc(32, 32, 3.2, 0, Math.PI * 2);
      ctx.fill();
    });
  },
  'wt-launch': (ctx) => {
    // Sleek launch vehicle pointing north with twin boosters and launch-pad base
    polygon(ctx, [
      [32, 6],
      [39, 19],
      [39, 43],
      [48, 51],
      [48, 54],
      [39, 51],
      [25, 51],
      [16, 54],
      [16, 51],
      [25, 43],
      [25, 19],
    ]);
    ctx.beginPath();
    ctx.roundRect(14, 54.5, 36, 3.5, 1.75);
    ctx.fill();
    cutout(ctx, () => {
      ctx.beginPath();
      ctx.arc(32, 26, 3.6, 0, Math.PI * 2);
      ctx.fill();
    });
  },
};

export interface ImageHost {
  hasImage(id: string): boolean;
  addImage(id: string, image: ImageData, options?: { pixelRatio?: number; sdf?: boolean }): void;
}

/** Add any shape the map does not have yet (a style reload removes them). */
export function registerIcons(map: ImageHost): void {
  for (const [id, draw] of Object.entries(ICON_DRAWINGS)) {
    if (map.hasImage(id)) continue;
    const image = make(draw);
    if (image) map.addImage(id, image, { pixelRatio: 2, sdf: true });
  }
}
