/*
 * Photo readiness measurements.
 *
 * Plain functions over pixel arrays so they can run in the page and in Node
 * tests. Results are advisory photographic guidelines, not official checks.
 * Loaded as a classic script; everything is exposed on `PassGridQuality`.
 */
(function (root) {
  "use strict";

  /* ------------------------------------------------------- thresholds --- */

  // Calibrated on real portraits and on blurred, darkened, brightened and
  // downscaled copies of them (see tests/quality.test.js and README).
  const LIMITS = {
    // Contrast-normalised Laplacian variance (see sharpnessScore), measured on
    // the face resampled to 256 px tall — roughly its printed size at 300 DPI.
    // Sharp portraits scored 120–180, a 1.5 px blur ~20, a 4 px blur ~3.
    sharpBlurry: 12,
    sharpSoft: 35,
    // Face luminance (0–255, Rec. 709 weights on sRGB values).
    darkMean: 75,
    brightMean: 205,
    clippedHighlights: 0.04, // share of face pixels at 250+
    crushedShadows: 0.08,    // share of face pixels at 12 or below
    unevenSides: 0.68,       // darker half / brighter half of the face
    // Background spread in CIELAB (combined standard deviation of L*, a*, b*).
    // Studio backdrop measured ~1.4, open sky ~4–5, a city street ~13.
    bgUniform: 6,
    bgBusy: 12,
    bgMinShare: 0.04,        // ignore if less than 4% of the frame is background
    // Effective print resolution of the cropped photo.
    dpiGood: 300,
    dpiMinimum: 200,
    // Face position inside the final frame.
    centerTolerance: 0.08,
    faceShareMax: 0.6,       // detector box height / frame height (target 0.5)
    faceShareMin: 0.4,
  };

  /* ------------------------------------------------------------ pixels --- */

  /** Rec. 709 luma of 8-bit sRGB values. */
  const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

  function toGray(rgba, w, h) {
    const out = new Float32Array(w * h);
    for (let i = 0, p = 0; i < out.length; i++, p += 4) out[i] = luma(rgba[p], rgba[p + 1], rgba[p + 2]);
    return out;
  }

  /** Variance of the 4-neighbour Laplacian: high for crisp detail, low for blur. */
  function laplacianVariance(gray, w, h) {
    let sum = 0, sumSq = 0, n = 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const v = gray[i - 1] + gray[i + 1] + gray[i - w] + gray[i + w] - 4 * gray[i];
        sum += v;
        sumSq += v * v;
        n++;
      }
    }
    if (!n) return 0;
    const mean = sum / n;
    return sumSq / n - mean * mean;
  }

  /**
   * Laplacian variance divided by the intensity variance, ×1000.
   * Dividing by contrast stops dark or low-contrast photos from looking
   * "blurry" just because all their differences are smaller.
   */
  function sharpnessScore(gray, w, h) {
    let sum = 0, sumSq = 0;
    for (let i = 0; i < gray.length; i++) { sum += gray[i]; sumSq += gray[i] * gray[i]; }
    const mean = sum / gray.length;
    const contrast = sumSq / gray.length - mean * mean;
    if (contrast < 1) return 0; // flat region: no detail to measure
    return (laplacianVariance(gray, w, h) / contrast) * 1000;
  }

  /** Brightness statistics of a region (usually the face). */
  function exposureStats(gray, w, h) {
    let sum = 0, high = 0, low = 0, left = 0, right = 0;
    const half = w / 2;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = gray[y * w + x];
        sum += v;
        if (v >= 250) high++;
        if (v <= 12) low++;
        if (x < half) left += v; else right += v;
      }
    }
    const n = w * h || 1;
    const lMean = left / Math.max(1, Math.floor(half) * h);
    const rMean = right / Math.max(1, (w - Math.floor(half)) * h);
    return {
      mean: sum / n,
      highlights: high / n,
      shadows: low / n,
      sideRatio: Math.min(lMean, rMean) / Math.max(1, Math.max(lMean, rMean)),
    };
  }

  function srgbToLinear(c) {
    c /= 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  /** sRGB (0–255) to CIELAB with a D65 white point. */
  function rgbToLab(r, g, b) {
    const R = srgbToLinear(r), G = srgbToLinear(g), B = srgbToLinear(b);
    const X = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047;
    const Y = 0.2126 * R + 0.7152 * G + 0.0722 * B;
    const Z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
    const f = t => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    const fx = f(X), fy = f(Y), fz = f(Z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }

  /**
   * Colour spread of the background pixels only (alpha below 0.05).
   * `alpha` is a 0–1 matte with the same size as `rgba`.
   */
  function backgroundStats(rgba, alpha, w, h) {
    let n = 0;
    const sum = [0, 0, 0], sumSq = [0, 0, 0];
    for (let i = 0; i < w * h; i++) {
      if (alpha[i] >= 0.05) continue;
      const lab = rgbToLab(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
      for (let k = 0; k < 3; k++) { sum[k] += lab[k]; sumSq[k] += lab[k] * lab[k]; }
      n++;
    }
    if (!n) return { share: 0, spread: 0, meanLab: [0, 0, 0] };
    const meanLab = sum.map(s => s / n);
    const variance = sumSq.reduce((acc, s, k) => acc + Math.max(0, s / n - meanLab[k] * meanLab[k]), 0);
    return { share: n / (w * h), spread: Math.sqrt(variance), meanLab };
  }

  /* ----------------------------------------------------------- verdicts --- */

  const item = (id, status, title, detail) => ({ id, status, title, detail });

  function checkFaces(count, detectorFailed) {
    if (detectorFailed) return item("faces", "info", "Face check unavailable", "Face detection could not run, so a centered crop is used.");
    if (count === 1) return item("faces", "pass", "Single face detected", "");
    if (count === 0) return item("faces", "warn", "No face detected", "Use a front-facing photo with the whole face visible. A centered crop is used for now.");
    return item("faces", "warn", `${count} faces detected`, "Passport photos should show one person. PassGrid uses the largest face.");
  }

  /**
   * @param face  face box in image pixels
   * @param crop  crop rectangle in image pixels
   */
  function checkPosition(face, crop) {
    if (!face) return item("position", "info", "Position not checked", "Needs a detected face.");
    const cx = (face.x + face.width / 2 - crop.x) / crop.w;
    const cy = (face.y + face.height / 2 - crop.y) / crop.h;
    const offX = Math.abs(cx - 0.5) > LIMITS.centerTolerance;
    const offY = Math.abs(cy - 0.42) > LIMITS.centerTolerance;
    if (face.y < face.height * 0.35) {
      return item("position", "warn", "Top of the head is near the edge", "Leave some space above the head when taking the photo, or part of it may be cut off.");
    }
    if (offX || offY) {
      const side = offX ? (cx < 0.5 ? "left" : "right") : (cy < 0.42 ? "top" : "bottom");
      return item("position", "warn", "Face is off-center", `The face is too close to the ${side} edge of the photo to be centered in the frame. Take the photo with more space around the head.`);
    }
    return item("position", "pass", "Face centered", "");
  }

  function checkHeadSize(face, crop) {
    if (!face) return item("size", "info", "Head size not checked", "Needs a detected face.");
    const share = face.height / crop.h;
    const pct = Math.round(share * 100);
    if (share > LIMITS.faceShareMax) {
      return item("size", "warn", "Face is too large in the frame", `The face takes up about ${pct}% of the frame height because the photo is very close-up. Step back or zoom out so the head and shoulders fit.`);
    }
    if (share < LIMITS.faceShareMin) {
      return item("size", "warn", "Face is small in the frame", `The face takes up only about ${pct}% of the frame height.`);
    }
    return item("size", "pass", "Head size looks typical", `Face is about ${pct}% of the frame height (general guideline; exact rules vary by country).`);
  }

  function checkSharpness(variance) {
    const v = Math.round(variance);
    if (variance < LIMITS.sharpBlurry) return item("sharpness", "warn", "Image appears blurry", `Fine detail on the face is very low (sharpness ${v}). Try taking another photo with steady hands and good light.`);
    if (variance < LIMITS.sharpSoft) return item("sharpness", "warn", "Image slightly soft", `The face is a little soft at print size (sharpness ${v}). A sharper photo will print better.`);
    return item("sharpness", "pass", "Image is sharp", "");
  }

  function checkExposure(stats) {
    const problems = [];
    if (stats.mean < LIMITS.darkMean) problems.push("the face is quite dark");
    if (stats.mean > LIMITS.brightMean) problems.push("the face is very bright");
    if (stats.highlights > LIMITS.clippedHighlights) problems.push("parts of the face are overexposed");
    if (stats.shadows > LIMITS.crushedShadows) problems.push("parts of the face are lost in shadow");
    if (stats.sideRatio < LIMITS.unevenSides) problems.push("one side of the face is much darker than the other");
    if (!problems.length) return item("lighting", "pass", "Lighting looks even", "Based on brightness only; check for shadows and reflections yourself.");
    const text = problems.join(", ");
    return item("lighting", "warn", "Lighting needs improvement", `${text[0].toUpperCase()}${text.slice(1)}. Face a window or soft light and retake the photo if you can.`);
  }

  function checkBackground(stats, replaced) {
    if (replaced) return item("background", "pass", "Background replaced with a solid color", "");
    if (!stats) return item("background", "info", "Background not checked", "Turn on background replacement to analyze the background.");
    if (stats.share < LIMITS.bgMinShare) return item("background", "info", "Background not checked", "Too little background is visible in the frame to judge.");
    if (stats.spread <= LIMITS.bgUniform) return item("background", "pass", "Background uniform", "");
    const busy = stats.spread > LIMITS.bgBusy;
    return item("background", "warn", busy ? "Background is busy" : "Background is uneven",
      `The background varies in color or brightness. Use a plain wall, or replace the background above.`);
  }

  /**
   * @param cropPx     crop rectangle height in source pixels
   * @param outHeightMm printed photo height in millimetres
   */
  function checkResolution(cropPx, outHeightMm) {
    const dpi = cropPx / (outHeightMm / 25.4);
    const d = Math.round(dpi);
    if (dpi >= LIMITS.dpiGood) return item("resolution", "pass", "Resolution sufficient", "");
    if (dpi >= LIMITS.dpiMinimum) return item("resolution", "warn", "Resolution is a little low", `The crop has enough detail for about ${d} DPI, so it will be enlarged to print at 300 DPI. It should still print acceptably.`);
    return item("resolution", "warn", "Resolution too low", `The crop has detail for only about ${d} DPI and will be enlarged a lot, which looks soft when printed. Use a larger original photo.`);
  }

  function overall(items) {
    return items.some(i => i.status === "warn") ? "review" : "good";
  }

  root.PassGridQuality = {
    LIMITS, luma, toGray, laplacianVariance, sharpnessScore, exposureStats, rgbToLab, backgroundStats,
    checkFaces, checkPosition, checkHeadSize, checkSharpness, checkExposure,
    checkBackground, checkResolution, overall,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
