/*
 * Manual mask corrections.
 *
 * Corrections live in their own RGBA layer: white paint means "keep",
 * black paint means "remove", and the paint's alpha says how strongly.
 * The predicted mask is never modified, so undo/reset are always possible.
 * Loaded as a classic script; exposed on `PassGridMaskEdit`.
 */
(function (root) {
  "use strict";

  /**
   * Combines the predicted cutout with the correction layer.
   * final alpha = predicted · (1 − paint) + target · paint
   * RGB is copied unchanged, so the photo's own pixels are never edited.
   */
  function applyCorrections(base, layer, out) {
    for (let i = 0; i < base.length; i += 4) {
      out[i] = base[i];
      out[i + 1] = base[i + 1];
      out[i + 2] = base[i + 2];
      const paint = layer[i + 3];
      if (paint === 0) {
        out[i + 3] = base[i + 3];
      } else {
        const p = paint / 255;
        out[i + 3] = Math.round(base[i + 3] * (1 - p) + layer[i] * p);
      }
    }
    return out;
  }

  /**
   * Evenly spaced brush positions between two points (excluding the start),
   * so fast pointer movement still paints a continuous line.
   */
  function interpolate(from, to, spacing) {
    const dx = to.x - from.x, dy = to.y - from.y;
    const dist = Math.hypot(dx, dy);
    const steps = Math.max(1, Math.ceil(dist / Math.max(0.5, spacing)));
    const pts = [];
    for (let s = 1; s <= steps; s++) pts.push({ x: from.x + (dx * s) / steps, y: from.y + (dy * s) / steps });
    return pts;
  }

  /** Bounding box of brush dabs, clipped to the image. */
  function dabBounds(points, radius, w, h) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of points) {
      x0 = Math.min(x0, p.x - radius); y0 = Math.min(y0, p.y - radius);
      x1 = Math.max(x1, p.x + radius); y1 = Math.max(y1, p.y + radius);
    }
    x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(w, Math.ceil(x1)); y1 = Math.min(h, Math.ceil(y1));
    if (x1 <= x0 || y1 <= y0) return null;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  /** Union of two rectangles (either may be null). */
  function unionRect(a, b) {
    if (!a) return b;
    if (!b) return a;
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
  }

  /**
   * Where the brush is fully opaque, as a fraction of its radius.
   * softness 0 → hard edge, 1 → fades from the centre.
   */
  const hardStop = softness => Math.max(0, Math.min(1, 1 - softness));

  root.PassGridMaskEdit = { applyCorrections, interpolate, dabBounds, unionRect, hardStop };
})(typeof globalThis !== "undefined" ? globalThis : this);
