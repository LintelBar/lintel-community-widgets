# Contributing a Lintel Widget

Thank you for sharing your widget with the Lintel community!

## 1. Prepare Your Widget Folder

Create a folder under `widgets/<id>/` where `<id>` exactly matches your `widget.json` `id` (reverse-domain format, e.g. `com.yourname.my-widget`):

```text
widgets/com.yourname.my-widget/
├── widget.json       # Required: Lintel manifest (tested in Lintel)
├── listing.json      # Required: Marketplace listing metadata (not bundled in the .zip)
├── main.js           # Required only if runtime is "script"
└── preview.png       # Optional: Screenshot (PNG/WebP/JPG, max 1 MiB, not bundled in the .zip)
```

> Do not commit `.lintel-imported`, `node_modules`, binaries (`.exe`, `.dll`, `.ps1`, `.bat`), or minified/obfuscated JS bundles.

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
