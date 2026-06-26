# MetPhotometricReference

Browser-based USD reference viewer for the MMA grayscale photometric target. The app autoloads a reference USDZ and renders it in a web environment using the checked-in USD Web View WASM runtime and stock Three.js.

## Motivation

This project is an experiment in presenting consistent lighting and reference targets for USD assets on the web. It is informed by Scott Geffert's IS&T Archiving 2025 paper, ["Reference Assets: Leveraging Traditional Photographic Techniques to Improve 3D Object Renditions"](https://library.imaging.org/archiving/articles/22/1/6).

The paper argues that as 3D imaging for cultural heritage evolves, practitioners need to assess both objective and subjective image quality, much as photographers did during the analog-to-digital transition. It connects mature 2D photographic documentation practice, international archiving/interchange standards, ISO 19264-1 objective image quality analysis, and the translation of studio camera and lighting techniques into rendered 3D scenes.

This viewer is a practical web/USD testbed for that idea: a known grayscale target, loaded consistently, with viewer-added lighting removed so that rendered results can be evaluated against authored USD lighting and reference-object expectations.

Use the `?` menu in the app to open the built-in Help modal for the current controls, stage switching, dropped-asset workflow, transform shortcuts, and viewer settings.

## Live Demo

https://met-photometric-reference.vercel.app/

## Runtime Assets

Vite serves everything in `public/` from the web root:

- `public/assets/` contains viewer-loaded reference assets. The app autoloads `/assets/MMA_Grayscale_sRGB_Copylight_Beta1.1.usdz`.
- `public/usd-webview-bindings/` contains the built WASM/JS runtime files fetched by the app.

`native/usd-webview-bindings/` contains the C++ source for rebuilding the WASM bindings. Frontend development does not require rebuilding these bindings; use the checked-in files under `public/usd-webview-bindings/`.

## Frontend Development

Prerequisites:

- Node.js 18 or newer
- npm

Install dependencies:

```sh
npm install
```

Run the local dev server:

```sh
npm run dev
```

Open:

```text
http://127.0.0.1:8000/
```

Build the frontend:

```sh
npm run build
```

Preview the production build:

```sh
npm run preview
```

The dev and preview servers intentionally use `127.0.0.1:8000` with cross-origin isolation headers, because the USD WASM runtime expects that browser environment.
