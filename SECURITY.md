# Security Policy

## Reporting a Malicious or Vulnerable Widget

If you spot a widget in the Lintel Marketplace that behaves unexpectedly, exfiltrates data, impersonates another app, or contains a security vulnerability:

1. **Private report (recommended for active exploits):** Email **contact@klemer.dev** with the widget ID, version, and details.
2. **Public issue:** Open an issue in this repository with the widget ID and commit link.

## Revocation Process

When a widget is confirmed malicious or compromised:

1. Maintainers add its `id` (and optionally specific `version` / `sha256`) to `revoked.json`.
2. Merging to `main` immediately removes the widget from `v1/registry.json` and publishes the updated `v1/revoked.json` to Cloudflare R2 (60-second cache TTL).
3. The Marketplace website removes the widget on the next deploy and stops serving its listing.

## Audit Guarantees & Boundaries

- **Declarative widgets** contain zero executable code and only access host-brokered data sources declared in `permissions`.
- **Sandboxed script widgets** execute inside a zero-capability Windows AppContainer + Job Object with host-enforced scopes and DPAPI-protected secrets.
- **Full-access script widgets** can invoke host processes and arbitrary filesystem/network APIs. Every full-access submission requires a written justification and line-by-line human review before publication, and users must explicitly opt in under **Settings → Advanced → Allow full-access widgets**.
