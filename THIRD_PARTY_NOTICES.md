# Third-party notices

PassGrid's own code is licensed under the MIT License (see `LICENSE`). The
following third-party components are redistributed in this repository and keep
their original licenses. Full license texts are stored next to each component.

| Component | Version | Location | License |
| --- | --- | --- | --- |
| [Transformers.js](https://github.com/huggingface/transformers.js) | 4.3.2 | `vendor/transformers-4.3.2/` | Apache-2.0 (`vendor/transformers-4.3.2/LICENSE`) |
| [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) | 1.31.0-dev.20260914 | `vendor/onnxruntime-web-1.31.0-dev.20260914/` | MIT (`vendor/onnxruntime-web-1.31.0-dev.20260914/LICENSE`) |
| [MODNet](https://github.com/ZHKKKe/MODNet), ONNX export [Xenova/modnet](https://huggingface.co/Xenova/modnet) | revision `fa2fa546` (fp16 weights) | `models/Xenova/modnet/` | Apache-2.0 (see `models/Xenova/modnet/README.md`) |

The ONNX Runtime WebAssembly binary is stored gzip-compressed
(`*.wasm.gz`) only to stay within Cloudflare Pages' 25 MiB per-file limit; it
is otherwise unmodified. `scripts/vendor-ai-assets.sh` reproduces every file
above from the pinned upstream versions.

Libraries loaded at runtime from public CDNs (not redistributed here):

- [face-api.js](https://github.com/justadudewhohacks/face-api.js) 0.22.2 — MIT
- [jsPDF](https://github.com/parallax/jsPDF) 2.5.1 — MIT
