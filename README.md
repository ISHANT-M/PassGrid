# PassGrid

PassGrid is a browser tool for turning an ordinary photo into a print-ready
sheet of passport-sized photographs. Upload a photo, pick a country preset
or a custom size, choose the paper you're going to print on, and PassGrid
detects the face, can replace the background using an on-device AI model,
crops and centers it, lays out a grid, and gives you back a PDF (or a single
high-resolution JPEG) ready to print.

Everything runs in the browser. There is no backend and no upload to a
server — the image never leaves the user's machine.

## Features

- Face detection to automatically center and crop the photo (falls back to
  a plain centered crop if no face is found)
- Built-in size presets: India, US, UK, Schengen/EU, China, Canada,
  Australia, Japan, plus a custom size field
- Paper size options: A4, US Letter, 4x6 in, 5x7 in
- Adjustable margins and spacing between photos, with optional cut guides
- Optional one-click enhancement (brightness, contrast, sharpening) for
  photos taken in poor lighting
- Photo readiness checklist: face count, position, head size, resolution,
  sharpness, lighting and background, with a crop guide overlay
- Optional AI background replacement (MODNet portrait matting) with white,
  gray, light blue, blue or any custom color, and Original / Replaced / Mask
  views. Measured timings (backend, initialisation, inference, edge
  refinement) are logged to the browser console as `[PassGrid] MODNet`
- Export as a print-ready PDF grid or a single high-quality JPEG

## Tech stack

Plain HTML, CSS and JavaScript. No build step, no framework, no bundler.
This keeps the project easy to read, easy to deploy for free, and fast to
load.

Two libraries are loaded from a CDN at runtime:

- [face-api.js](https://github.com/justadudewhohacks/face-api.js) for face
  detection (TinyFaceDetector model)
- [jsPDF](https://github.com/parallax/jsPDF) for generating the PDF grid

The AI background feature is fully self-hosted (no CDN, no cloud API):

- [Transformers.js](https://github.com/huggingface/transformers.js) 4.3.2 and
  [ONNX Runtime Web](https://onnxruntime.ai/) (WebAssembly backend) in `vendor/`
- [MODNet](https://huggingface.co/Xenova/modnet) fp16 ONNX weights (12.4 MB)
  in `models/`

Everything else — cropping, resizing, the enhancement filters, the grid
layout math — is plain canvas code in `app.js`.

## AI background replacement

The feature is off by default. When it is turned on:

1. `app.js` copies the photo's pixels (capped at 12 MP) plus a ≤1024 px
   model input and hands them to a module Web Worker
   (`ai/segmentation-worker.js`), so the page stays responsive.
2. The worker loads ONNX Runtime and MODNet once per session from the same
   origin (`env.allowRemoteModels = false`, so nothing is fetched from the
   Hugging Face Hub) and runs inference on the WebAssembly CPU backend.
3. MODNet returns a soft alpha matte (512 px short edge). `ai/matting.js`
   upsamples it bilinearly to the photo's resolution, estimates the old
   background colour around soft edges and solves
   `I = αF + (1 − α)B` for the foreground colour `F`, which removes colour
   halos in hair.
4. The result is a full-resolution cutout (original RGB + alpha). It is kept
   separate from the original image, which is never overwritten.
5. `buildCroppedCanvas()` uses the same face-based crop rectangle as before,
   fills the chosen colour and draws the cutout on top:
   `output = α·F + (1 − α)·colour`. Enhancement is applied afterwards and the
   background colour is restored exactly, so exports match the preview.

Changing the colour only re-composites the cached cutout; the model never
re-runs. Every upload gets an id so a late result from an older photo is
discarded, and downloads are disabled while a requested replacement is still
processing. If the model cannot run, the feature turns itself off with a
message and the original photo is used.

WebGPU was evaluated but produced corrupted mattes with the fp16 weights, so
the validated WebAssembly backend is used everywhere (about 2 s per photo on
a laptop, after a one-time ~16 MB download that the browser caches).

### Refine edges

Inside the background section, “Refine edges” lets you paint corrections on
the preview: *Keep foreground* restores parts of the person, *Remove
background* clears leftovers. Brush size and softness are adjustable, with
undo, redo and reset.

- Corrections are stored as strokes and painted into a separate layer; the
  predicted mask is never changed, so reset is exact and undo replays
  strokes instead of keeping full-size image copies.
- Final alpha = predicted · (1 − paint) + target · paint, so unpainted areas
  keep their soft edges and the photo's RGB pixels are never edited.
- The raw cutout pixels are kept outside a canvas because canvases store
  premultiplied alpha and would lose the colour of fully transparent
  pixels that a “Keep” stroke brings back.
- Brush positions are mapped through the preview's on-screen size, so
  painting works at any zoom level and on touch screens.
- The corrected cutout is what the crop, grid, JPEG and PDF use.

## Photo readiness checks

Run in the browser on the uploaded photo, using the face box from the
existing face detector and, when available, the existing background mask.
Nothing is re-detected when the photo size or background colour changes.

| Check | How it works |
| --- | --- |
| Faces | Number of faces found by TinyFaceDetector (the largest drives the crop). |
| Position | Where the face centre lands in the final crop; flags faces too close to an edge or with the top of the head near the photo edge. |
| Head size | Face box height as a share of the crop height (general guideline). |
| Resolution | Real source pixels in the crop ÷ printed height = effective DPI (warns below 300, strongly below 200). Changing DPI metadata does not add detail. |
| Sharpness | Variance of the Laplacian on the face, resampled to its printed size (256 px), divided by the face's contrast so dark photos aren't mistaken for blurry ones. |
| Lighting | Face brightness, share of clipped highlights and crushed shadows, and left/right balance. Brightness only — not a full lighting assessment. |
| Background | Colour spread (CIELAB standard deviation) of background pixels inside the crop, using the existing mask. |

Thresholds were calibrated on real portraits and on blurred, darkened,
brightened, off-centre, downscaled and two-person versions of them. All
results are advisory; nothing here certifies a photo for an official
application.

### Hosting on Cloudflare Pages

Cloudflare Pages limits each file to 25 MiB. The largest files are the fp16
model (12.4 MB) and the ONNX Runtime WASM binary, which is stored gzip
compressed (3.5 MB instead of 13.6 MB) and decompressed in the browser with
`DecompressionStream`. `_headers` gives the versioned runtime files a long
cache lifetime. No build step or configuration change is required.

To update or re-create the AI assets, run `scripts/vendor-ai-assets.sh`.

## Running it locally

No install step is required. Any static file server works, for example:

```
npx serve .
```

or just open `index.html` directly in a browser. Face detection and the AI
background worker need the page to be served over `http://` or `https://`
(not `file://`), so a local server is recommended over double-clicking the
file.

## Tests

The matting maths (bilinear mask upsampling, background-colour estimation,
edge decontamination and compositing), the readiness measurements and the
mask-correction blending have unit tests that use Node's built-in test
runner:

```
node --test tests/*.test.js
```

## Project structure

```
index.html      Main tool and supporting guidance
about.html      Project explanation and printing guidance
privacy.html    Privacy and third-party service disclosures
styles.css      Shared responsive styling
app.js          Upload, face detection, AI background UI, cropping, grid layout, PDF/JPEG export
ai/             Segmentation worker and pure matting helpers
vision/         Photo readiness measurements and mask-correction helpers
vendor/         Pinned Transformers.js and ONNX Runtime Web files
models/         MODNet fp16 ONNX model and configuration
scripts/        Script that re-creates vendor/ and models/
tests/          Unit tests for matting, readiness checks and mask corrections
_headers        Cloudflare Pages cache headers
assets/         Favicon and logo (SVG)
```


## Limitations

- Face detection runs a lightweight model in the browser. It works well for
  a single, front-facing, well-lit face, but can miss faces in poor
  lighting, at an angle, or wearing certain accessories. When it can't find
  a face, the tool falls back to a centered crop.
- AI background replacement can make mistakes with busy backgrounds,
  clothing that matches the background, or very fine flyaway hair. Use the
  Mask view to check the result and turn the feature off if needed. It runs
  on the CPU, so older phones may take several seconds per photo.
- This tool helps produce a correctly sized and cropped photo, but does not
  guarantee compliance with every country's official passport photo rules
  (background color, headwear rules, expression, etc). Check your country's
  requirements before submitting a printed photo.

## License

Licensed under the [MIT License](LICENSE). Bundled third-party components
keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Credits

Developed by Ishant Mehndiratta — [github.com/ISHANT-M](https://github.com/ISHANT-M)
