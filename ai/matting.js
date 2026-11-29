/*
 * Pure image-matting helpers used by the segmentation worker.
 *
 * Nothing in here touches the DOM, the network or the model; it only turns a
 * low-resolution MODNet alpha matte into a full-resolution, colour-corrected
 * foreground cutout. Keeping it pure makes it easy to unit test in Node.
 */

/** Clamp a number into [lo, hi]. */
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Pre-computes bilinear sampling positions for one axis using pixel-centre
 * alignment, so a resized mask stays registered with the source image.
 */
function axisSamples(srcSize, dstSize) {
  const i0 = new Int32Array(dstSize);
  const i1 = new Int32Array(dstSize);
  const t = new Float32Array(dstSize);
  const scale = srcSize / dstSize;
  for (let d = 0; d < dstSize; d++) {
    const s = clamp((d + 0.5) * scale - 0.5, 0, srcSize - 1);
    const lo = Math.floor(s);
    i0[d] = lo;
    i1[d] = Math.min(lo + 1, srcSize - 1);
    t[d] = s - lo;
  }
  return { i0, i1, t };
}

/**
 * Smooth (bilinear) resize of an interleaved image with any channel count.
 * Deliberately not nearest-neighbour: that would leave blocky mask edges.
 */
export function resizeBilinear(src, sw, sh, channels, dw, dh) {
  const out = new Float32Array(dw * dh * channels);
  const xs = axisSamples(sw, dw);
  const ys = axisSamples(sh, dh);
  for (let y = 0; y < dh; y++) {
    const r0 = ys.i0[y] * sw, r1 = ys.i1[y] * sw, ty = ys.t[y];
    for (let x = 0; x < dw; x++) {
      const c0 = xs.i0[x], c1 = xs.i1[x], tx = xs.t[x];
      const a = (r0 + c0) * channels, b = (r0 + c1) * channels;
      const c = (r1 + c0) * channels, d = (r1 + c1) * channels;
      const o = (y * dw + x) * channels;
      for (let k = 0; k < channels; k++) {
        const top = src[a + k] + (src[b + k] - src[a + k]) * tx;
        const bottom = src[c + k] + (src[d + k] - src[c + k]) * tx;
        out[o + k] = top + (bottom - top) * ty;
      }
    }
  }
  return out;
}

/** In-place separable box blur of an interleaved Float32 image. */
export function boxBlur(data, w, h, channels, radius) {
  if (radius < 1) return data;
  const tmp = new Float32Array(data.length);
  const span = radius * 2 + 1;
  const sums = new Float64Array(channels);
  // Horizontal pass: data -> tmp
  for (let y = 0; y < h; y++) {
    const row = y * w;
    sums.fill(0);
    for (let i = -radius; i <= radius; i++) {
      const p = (row + clamp(i, 0, w - 1)) * channels;
      for (let k = 0; k < channels; k++) sums[k] += data[p + k];
    }
    for (let x = 0; x < w; x++) {
      const o = (row + x) * channels;
      for (let k = 0; k < channels; k++) tmp[o + k] = sums[k] / span;
      const add = (row + clamp(x + radius + 1, 0, w - 1)) * channels;
      const sub = (row + clamp(x - radius, 0, w - 1)) * channels;
      for (let k = 0; k < channels; k++) sums[k] += data[add + k] - data[sub + k];
    }
  }
  // Vertical pass: tmp -> data
  for (let x = 0; x < w; x++) {
    sums.fill(0);
    for (let i = -radius; i <= radius; i++) {
      const p = (clamp(i, 0, h - 1) * w + x) * channels;
      for (let k = 0; k < channels; k++) sums[k] += tmp[p + k];
    }
    for (let y = 0; y < h; y++) {
      const o = (y * w + x) * channels;
      for (let k = 0; k < channels; k++) data[o + k] = sums[k] / span;
      const add = (clamp(y + radius + 1, 0, h - 1) * w + x) * channels;
      const sub = (clamp(y - radius, 0, h - 1) * w + x) * channels;
      for (let k = 0; k < channels; k++) sums[k] += tmp[add + k] - tmp[sub + k];
    }
  }
  return data;
}

/**
 * Estimates the original background colour around every pixel of a
 * low-resolution image. Only confidently-background pixels (alpha < 0.1)
 * contribute, so the estimate is not polluted by the person's colours.
 * Returns RGB plus a confidence weight (4 interleaved floats per pixel).
 */
export function estimateBackground(rgba, matte, w, h, radius) {
  const acc = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const a = matte[i];
    const weight = a < 0.1 ? 1 - a : 0;
    acc[i * 4] = rgba[i * 4] * weight;
    acc[i * 4 + 1] = rgba[i * 4 + 1] * weight;
    acc[i * 4 + 2] = rgba[i * 4 + 2] * weight;
    acc[i * 4 + 3] = weight;
  }
  // Two box passes approximate a Gaussian without the cost of a wide kernel.
  boxBlur(acc, w, h, 4, radius);
  boxBlur(acc, w, h, 4, radius);
  for (let i = 0; i < w * h; i++) {
    const weight = acc[i * 4 + 3];
    if (weight > 1e-4) {
      acc[i * 4] /= weight;
      acc[i * 4 + 1] /= weight;
      acc[i * 4 + 2] /= weight;
    }
  }
  return acc;
}

/**
 * Builds the full-resolution cutout used for compositing.
 *
 * For soft edge pixels the observed colour is I = a·F + (1 − a)·B, where B is
 * the old background. Solving for F removes the old background colour that
 * would otherwise show up as a halo once the new colour is applied. The final
 * composite (done later on a canvas) is then a·F + (1 − a)·newColour.
 *
 * @param {Uint8ClampedArray} full  RGBA source pixels (W × H)
 * @param {Float32Array} matte      alpha matte in [0, 1] (mw × mh)
 * @param {Float32Array|null} bg    background estimate from estimateBackground (mw × mh)
 * @returns {Uint8ClampedArray}     RGBA: RGB = foreground colour, A = alpha
 */
export function buildCutout(full, W, H, matte, mw, mh, bg) {
  const out = new Uint8ClampedArray(W * H * 4);
  const xs = axisSamples(mw, W);
  const ys = axisSamples(mh, H);
  for (let y = 0; y < H; y++) {
    const r0 = ys.i0[y] * mw, r1 = ys.i1[y] * mw, ty = ys.t[y];
    for (let x = 0; x < W; x++) {
      const c0 = xs.i0[x], c1 = xs.i1[x], tx = xs.t[x];
      const top = matte[r0 + c0] + (matte[r0 + c1] - matte[r0 + c0]) * tx;
      const bottom = matte[r1 + c0] + (matte[r1 + c1] - matte[r1 + c0]) * tx;
      const a = clamp(top + (bottom - top) * ty, 0, 1);
      const p = (y * W + x) * 4;
      let r = full[p], g = full[p + 1], b = full[p + 2];

      if (bg && a > 0.004 && a < 0.996) {
        const q00 = (r0 + c0) * 4, q01 = (r0 + c1) * 4;
        const q10 = (r1 + c0) * 4, q11 = (r1 + c1) * 4;
        const w00 = (1 - tx) * (1 - ty), w01 = tx * (1 - ty);
        const w10 = (1 - tx) * ty, w11 = tx * ty;
        const conf = bg[q00 + 3] * w00 + bg[q01 + 3] * w01 + bg[q10 + 3] * w10 + bg[q11 + 3] * w11;
        if (conf > 1e-3) {
          const br = bg[q00] * w00 + bg[q01] * w01 + bg[q10] * w10 + bg[q11] * w11;
          const bgc = bg[q00 + 1] * w00 + bg[q01 + 1] * w01 + bg[q10 + 1] * w10 + bg[q11 + 1] * w11;
          const bb = bg[q00 + 2] * w00 + bg[q01 + 2] * w01 + bg[q10 + 2] * w10 + bg[q11 + 2] * w11;
          const inv = 1 - a;
          r = clamp((r - inv * br) / a, 0, 255);
          g = clamp((g - inv * bgc) / a, 0, 255);
          b = clamp((b - inv * bb) / a, 0, 255);
        }
      }
      out[p] = r;
      out[p + 1] = g;
      out[p + 2] = b;
      out[p + 3] = Math.round(a * 255);
    }
  }
  return out;
}

/** Converts a matte to an 8-bit greyscale RGBA image for the "Mask" view. */
export function matteToGreyscale(matte, w, h) {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = Math.round(clamp(matte[i], 0, 1) * 255);
    out[i * 4] = v;
    out[i * 4 + 1] = v;
    out[i * 4 + 2] = v;
    out[i * 4 + 3] = 255;
  }
  return out;
}

/** Reference composite used by tests: a·F + (1 − a)·C per channel. */
export function compositePixel(fg, alpha, color) {
  return fg.map((f, i) => f * alpha + color[i] * (1 - alpha));
}
