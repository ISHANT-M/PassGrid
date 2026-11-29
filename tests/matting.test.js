// Unit tests for the pure matting helpers. Run with: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import {
  resizeBilinear, boxBlur, estimateBackground, buildCutout, matteToGreyscale, compositePixel,
} from "../ai/matting.js";

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

test("bilinear resize keeps constants constant", () => {
  const src = new Float32Array(4 * 3).fill(0.6);
  const out = resizeBilinear(src, 4, 3, 1, 17, 11);
  out.forEach(v => close(v, 0.6, 1e-6, "constant"));
});

test("bilinear upscaling is smooth, not nearest-neighbour", () => {
  const src = Float32Array.from([0, 1]); // 2×1 step edge
  const out = resizeBilinear(src, 2, 1, 1, 8, 1);
  const distinct = new Set(Array.from(out, v => v.toFixed(3)));
  assert.ok(distinct.size > 2, `expected intermediate values, got ${[...distinct]}`);
  for (let i = 1; i < out.length; i++) assert.ok(out[i] >= out[i - 1], "monotonic");
  close(out[0], 0, 1e-6, "left end");
  close(out[7], 1, 1e-6, "right end");
});

test("bilinear resize keeps pixel centres aligned", () => {
  // Downscale then compare the centre of mass: it must not drift.
  const w = 64, src = new Float32Array(w);
  src[20] = 1;
  const out = resizeBilinear(src, w, 1, 1, w * 2, 1);
  let m = 0, s = 0;
  out.forEach((v, i) => { m += v * (i + 0.5); s += v; });
  close(m / s / 2, 20.5, 0.01, "centre of mass");
});

test("box blur preserves the mean", () => {
  const w = 9, h = 7, data = new Float32Array(w * h);
  data[30] = 63;
  boxBlur(data, w, h, 1, 2);
  close(data.reduce((a, b) => a + b, 0), 63, 1.5, "sum");
});

test("background estimate ignores foreground colours", () => {
  const w = 20, h = 1, rgba = new Float32Array(w * 4), matte = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const fg = x >= 10;
    matte[x] = fg ? 1 : 0;
    rgba.set(fg ? [255, 0, 0, 255] : [0, 200, 0, 255], x * 4);
  }
  const bg = estimateBackground(rgba, matte, w, h, 3);
  // Right next to the person the estimate is still pure green.
  close(bg[9 * 4], 0, 1e-3, "red");
  close(bg[9 * 4 + 1], 200, 1e-3, "green");
});

test("cutout removes old background spill from soft edges", () => {
  // Synthetic soft edge: I = a·F + (1 − a)·B with F red and B green.
  const W = 40, H = 1, F = [220, 40, 30], B = [20, 180, 60];
  const matte = new Float32Array(W), full = new Uint8ClampedArray(W * 4), rgba = new Float32Array(W * 4);
  for (let x = 0; x < W; x++) {
    const a = x < 15 ? 0 : x > 25 ? 1 : (x - 15) / 10;
    matte[x] = a;
    const px = F.map((f, i) => f * a + B[i] * (1 - a));
    full.set([...px, 255], x * 4);
    rgba.set([...px, 255], x * 4);
  }
  const bg = estimateBackground(rgba, matte, W, H, 8);
  const cut = buildCutout(full, W, H, matte, W, H, bg);
  const white = [255, 255, 255];
  for (let x = 16; x < 25; x++) {
    const a = cut[x * 4 + 3] / 255;
    const fg = [cut[x * 4], cut[x * 4 + 1], cut[x * 4 + 2]];
    fg.forEach((v, i) => close(v, F[i], 6, `foreground colour at x=${x}`));
    const out = compositePixel(fg, a, white);
    const ideal = compositePixel(F, matte[x], white);
    out.forEach((v, i) => close(v, ideal[i], 4, `composite at x=${x}`));
  }
  // Fully opaque pixels are untouched; fully transparent ones have zero alpha.
  assert.deepEqual([...cut.slice(30 * 4, 30 * 4 + 4)], [220, 40, 30, 255]);
  assert.equal(cut[5 * 4 + 3], 0);
});

test("cutout upsamples the matte to the photo resolution", () => {
  const matte = Float32Array.from([0, 1, 0, 1]); // 2×2
  const full = new Uint8ClampedArray(8 * 8 * 4).fill(128);
  const cut = buildCutout(full, 8, 8, matte, 2, 2, null);
  const alphas = new Set();
  for (let i = 3; i < cut.length; i += 4) alphas.add(cut[i]);
  assert.ok(alphas.size > 2, "soft alpha values between columns");
});

test("composite formula matches a·F + (1 − a)·C", () => {
  assert.deepEqual(compositePixel([200, 100, 0], 1, [255, 255, 255]), [200, 100, 0]);
  assert.deepEqual(compositePixel([200, 100, 0], 0, [10, 20, 30]), [10, 20, 30]);
  assert.deepEqual(compositePixel([200, 100, 0], 0.5, [0, 0, 0]), [100, 50, 0]);
});

test("mask view is opaque greyscale", () => {
  const out = matteToGreyscale(Float32Array.from([0, 0.5, 1]), 3, 1);
  assert.deepEqual([...out], [0, 0, 0, 255, 128, 128, 128, 255, 255, 255, 255, 255]);
});
