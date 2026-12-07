# Contributing a Lintel Widget

Thank you for sharing your widget with the Lintel community!

## 1. Prepare Your Widget Folder

Create a folder under `widgets/<id>/` where `<id>` exactly matches your `widget.json` `id` (reverse-domain format, e.g. `com.yourname.my-widget`):

```text
widgets/com.yourname.my-widget/
├── widget.json       # Required: Lintel manifest (tested in Lintel)
├── listing.json      # Required: Marketplace listing metadata (not bundled in the .zip)
├── main.js           # Required only if runtime is "script"
├── preview.png       # Optional: catalog card thumbnail
├── screenshot-1.png  # Optional: detail page carousel, slide 1
├── screenshot-2.png  # Optional: slide 2
└── screenshot-3.png  # Optional: slide 3
```

> Do not commit `.lintel-imported`, `node_modules`, binaries (`.exe`, `.dll`, `.ps1`, `.bat`), or minified/obfuscated JS bundles.

### Marketplace images (optional)

| File | Where it appears |
| --- | --- |
| `preview.png` | Thumbnail on the widget card in the Marketplace catalog |
| `screenshot-1.png` … `screenshot-3.png` | Carousel on the widget's Marketplace page, in numeric order (max 3) |

- Formats: PNG, WebP or JPEG (`.png`, `.webp`, `.jpg`, `.jpeg`); max **1 MiB** each. A 16:9 aspect ratio works best; images are shown without cropping or stretching.
- Without a preview, the catalog card uses `screenshot-1`. Without screenshots, the widget page shows the preview.
- Images are **not** bundled in the `.zip`; they are published alongside the version, so bump `version` to change them.
- Validation rejects more than 3 screenshots, duplicate numbers (e.g. `screenshot-1.png` + `screenshot-1.webp`), files over 1 MiB, and files that are not real PNG/WebP/JPEG images.

## 2. Create `listing.json`

```json
{
  "author": {
    "name": "Your Name",
    "github": "your-github-username",
    "url": "https://github.com/your-github-username"
  },
  "description": "A clear explanation of what the widget shows and how to configure it.",
  "tags": ["productivity", "dev"],
  "license": "MIT",
  "minLintelVersion": "0.1.0"
}
```

If your widget uses `"trust": "full"`, you **must** also include `"fullAccessReason"` (>= 20 characters) explaining why `declarative` or `sandboxed` cannot accomplish the task, which processes/files/hosts it touches, and how user data stays safe.

## 3. Validate Locally

```bash
npm ci
npm run check
```

## 4. Open a Pull Request

1. Fork this repository and add your widget folder under `widgets/<id>/`.
2. Fill out the Pull Request template completely.
3. Wait for the automated audit (`audit-pr.yml`) and maintainer review.
4. Once merged to `main`, the CI automatically builds a deterministic `.zip`, computes its SHA-256 checksum, publishes it to `https://registry.lintel.klemer.dev`, and updates the Marketplace.

## Updating an Existing Widget

- Only the original `author.github` (or a Lintel maintainer) may update an existing widget ID.
- Published versions are **immutable**: whenever any package file changes, increment `version` in `widget.json` using semver (e.g. `1.0.0` → `1.0.1`).
