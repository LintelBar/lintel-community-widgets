# Lintel Community Widgets

Official community widget registry for [Lintel](https://lintel.klemer.dev) — a native top bar for Windows.

Every widget published to the [Lintel Marketplace](https://lintel.klemer.dev/marketplace/) is submitted via Pull Request to this repository, audited through automated schema and security checks plus human review, and packaged into an immutable `.zip` archive with a SHA-256 checksum on Cloudflare R2.

## Submitting a Widget

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the complete guide, including folder structure, `listing.json` fields, and audit criteria for all three trust tiers (`declarative`, `sandboxed`, and `full`).

## Trust Tiers

| Tier | Runtime | What it means |
|---|---|---|
| **Declarative** | `runtime: "declarative"` | Pure JSON manifest, zero executable code. Fastest review. |
| **Sandboxed JS** | `runtime: "script"` (`trust: "sandboxed"`) | JavaScript running inside a zero-capability Windows AppContainer + Job Object with explicit host/path scopes and DPAPI secrets. |
| **Full Access** | `runtime: "script"` (`trust: "full"`) | Unrestricted file, process, and network access. Requires a written justification (`fullAccessReason`), mandatory line-by-line review, and an explicit opt-in in Lintel Settings. |

## Local Verification

```bash
npm ci
npm run check   # Validates schema, runtime constraints, listing.json, and security rules
npm run build   # Generates deterministic .zip files and dist/v1/registry.json
```

## Maintainer Setup (Cloudflare R2 & Optional AI Triage)

Configure these GitHub repository **Secrets** under **Settings → Secrets and variables → Actions**:

- `R2_ACCOUNT_ID` — Cloudflare account ID
- `R2_ACCESS_KEY_ID` — R2 API token access key ID (Object Read & Write on the registry bucket)
- `R2_SECRET_ACCESS_KEY` — R2 API token secret access key
- `R2_BUCKET_NAME` — Name of the R2 bucket (e.g. `lintel-registry`)
- `CLOUDFLARE_DEPLOY_HOOK_URL` *(optional)* — Cloudflare Workers Builds deploy hook to rebuild `lintel.klemer.dev` after publishing
- `GEMINI_API_KEY` or `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` *(optional)* — Enables advisory AI security triage comments on PRs

Optional repository **Variable**:
- `R2_PUBLIC_URL` — Public custom domain attached to the R2 bucket (defaults to `https://registry.lintel.klemer.dev`).

## Security & Takedowns

Found a security issue or suspicious widget? See [SECURITY.md](./SECURITY.md).
