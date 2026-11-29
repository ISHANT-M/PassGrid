// Tests for the readiness measurements and mask corrections.
// Run with: node --test tests/*.test.js
import test from "node:test";
import assert from "node:assert/strict";
import "../vision/quality.js";
import "../vision/mask-edit.js";

const Q = globalThis.PassGridQuality;
const M = globalThis.PassGridMaskEdit;

// Deterministic pseudo-random texture so tests are repeatable.
function texture(w, h, seed = 1) {
  const out = new Float32Array(w * h);
  let s = seed;
  for (let i = 0; i < out.length; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    out[i] = 100 + (s % 60);
  }
  return out;
}

function boxBlur(gray, w, h, r) {
  const out = new Float32Array(gray.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0, n = 0;
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const xx = Math.min(w - 1, Math.max(0, x + dx)), yy = Math.min(h - 1, Math.max(0, y + dy));
          sum += gray[yy * w + xx]; n++;
        }
      }
      out[y * w + x] = sum / n;
    }
  }
  return out;
}

test("Laplacian variance drops when an image is blurred", () => {
  const w = 64, h = 64, sharp = texture(w, h);
  const vSharp = Q.laplacianVariance(sharp, w, h);
  const vBlur = Q.laplacianVariance(boxBlur(sharp, w, h, 2), w, h);
  assert.ok(vSharp > 10 * vBlur, `${vSharp} vs ${vBlur}`);
  assert.equal(Q.laplacianVariance(new Float32Array(w * h).fill(80), w, h), 0);
});

test("sharpness score ignores overall brightness and contrast", () => {
  const w = 64, h = 64, sharp = texture(w, h);
  const darker = sharp.map(v => v * 0.3);
  const a = Q.sharpnessScore(sharp, w, h), b = Q.sharpnessScore(darker, w, h);
  assert.ok(Math.abs(a - b) / a < 1e-3, `${a} vs ${b}`);
  assert.ok(Q.sharpnessScore(boxBlur(sharp, w, h, 3), w, h) < a * 0.3, "blur lowers the score");
  assert.equal(Q.checkSharpness(5).status, "warn");
  assert.equal(Q.checkSharpness(a).status, "pass");
  assert.equal(Q.sharpnessScore(new Float32Array(w * h).fill(9), w, h), 0);
});

test("exposure statistics flag dark, clipped and uneven faces", () => {
  const w = 10, h = 10;
  const dark = new Float32Array(w * h).fill(40);
  assert.equal(Q.checkExposure(Q.exposureStats(dark, w, h)).status, "warn");
  const even = new Float32Array(w * h).fill(140);
  assert.equal(Q.checkExposure(Q.exposureStats(even, w, h)).status, "pass");
  const uneven = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) uneven[y * w + x] = x < 5 ? 60 : 170;
  const stats = Q.exposureStats(uneven, w, h);
  assert.ok(stats.sideRatio < 0.4);
  assert.match(Q.checkExposure(stats).detail, /one side/i);
  const blown = new Float32Array(w * h).fill(140);
  blown.fill(255, 0, 20);
  assert.match(Q.checkExposure(Q.exposureStats(blown, w, h)).detail, /overexposed/);
});

test("CIELAB conversion matches reference values", () => {
  const white = Q.rgbToLab(255, 255, 255);
  assert.ok(Math.abs(white[0] - 100) < 0.1 && Math.abs(white[1]) < 0.1 && Math.abs(white[2]) < 0.1);
  const red = Q.rgbToLab(255, 0, 0); // reference ≈ (53.24, 80.09, 67.20)
  assert.ok(Math.abs(red[0] - 53.24) < 0.2 && Math.abs(red[1] - 80.09) < 0.3 && Math.abs(red[2] - 67.2) < 0.3);
});

test("background statistics ignore the person and measure spread", () => {
  const w = 20, h = 10, rgba = new Uint8ClampedArray(w * h * 4), alpha = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const person = i % w >= 10;
    alpha[i] = person ? 1 : 0;
    rgba.set(person ? [200, 30, 30, 255] : [230, 230, 230, 255], i * 4);
  }
  const flat = Q.backgroundStats(rgba, alpha, w, h);
  assert.ok(flat.spread < 0.01, `flat spread ${flat.spread}`);
  assert.equal(flat.share, 0.5);
  assert.equal(Q.checkBackground(flat, false).status, "pass");
  for (let i = 0; i < w * h; i += 2) if (!alpha[i]) rgba.set([40, 90, 160, 255], i * 4);
  assert.equal(Q.checkBackground(Q.backgroundStats(rgba, alpha, w, h), false).status, "warn");
  assert.equal(Q.checkBackground(null, true).status, "pass");
  assert.equal(Q.checkBackground(null, false).status, "info");
});

test("resolution uses real pixels per inch of the crop", () => {
  // 45 mm at 300 DPI needs 531 px.
  assert.equal(Q.checkResolution(600, 45).status, "pass");
  assert.match(Q.checkResolution(420, 45).title, /little low/);
  assert.match(Q.checkResolution(200, 45).title, /too low/);
});

test("position and head-size checks use the crop rectangle", () => {
  const face = { x: 400, y: 300, width: 200, height: 200 };
  const centred = { x: 300, y: 232, w: 400, h: 400 };
  assert.equal(Q.checkPosition(face, centred).status, "pass");
  assert.equal(Q.checkHeadSize(face, centred).status, "pass");
  const shifted = { x: 400, y: 232, w: 400, h: 400 };
  assert.match(Q.checkPosition(face, shifted).detail, /left edge/);
  assert.equal(Q.checkHeadSize(face, { ...centred, h: 280 }).status, "warn");
  assert.match(Q.checkPosition({ ...face, y: 20 }, centred).title, /Top of the head/);
  assert.equal(Q.checkPosition(null, centred).status, "info");
});

test("face count wording", () => {
  assert.equal(Q.checkFaces(1, false).status, "pass");
  assert.equal(Q.checkFaces(0, false).status, "warn");
  assert.match(Q.checkFaces(3, false).title, /3 faces/);
  assert.equal(Q.checkFaces(0, true).status, "info");
  assert.equal(Q.overall([{ status: "pass" }, { status: "info" }]), "good");
  assert.equal(Q.overall([{ status: "pass" }, { status: "warn" }]), "review");
});

test("corrections blend paint over the predicted alpha and keep RGB", () => {
  const base = Uint8ClampedArray.from([10, 20, 30, 0, 40, 50, 60, 128, 70, 80, 90, 255]);
  const layer = Uint8ClampedArray.from([255, 255, 255, 255, 0, 0, 0, 0, 0, 0, 0, 128]);
  const out = M.applyCorrections(base, layer, new Uint8ClampedArray(12));
  assert.deepEqual([...out.slice(0, 3)], [10, 20, 30], "RGB untouched");
  assert.equal(out[3], 255, "keep paint restores a removed pixel");
  assert.equal(out[7], 128, "unpainted pixel keeps the soft predicted edge");
  assert.equal(out[11], 127, "half-strength remove paint halves alpha");
});

test("stroke interpolation and bounds", () => {
  const pts = M.interpolate({ x: 0, y: 0 }, { x: 10, y: 0 }, 2);
  assert.equal(pts.length, 5);
  assert.deepEqual(pts.at(-1), { x: 10, y: 0 });
  assert.deepEqual(M.dabBounds([{ x: 5, y: 5 }], 3, 8, 8), { x: 2, y: 2, w: 6, h: 6 });
  assert.equal(M.dabBounds([{ x: -50, y: -50 }], 3, 8, 8), null);
  assert.deepEqual(M.unionRect({ x: 0, y: 0, w: 2, h: 2 }, { x: 5, y: 1, w: 1, h: 4 }), { x: 0, y: 0, w: 6, h: 5 });
  assert.equal(M.hardStop(0), 1);
  assert.equal(M.hardStop(1), 0);
});
