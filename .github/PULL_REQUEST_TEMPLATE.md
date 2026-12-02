## Widget Submission

- **Widget ID**: `com.example.my-widget`
- **Version**: `1.0.0`
- **Submission type**: [ ] New widget  [ ] Update to existing widget
- **Runtime & Trust tier**:
  - [ ] Declarative (`runtime: "declarative"` — no code)
  - [ ] Sandboxed Script (`runtime: "script"`, `trust: "sandboxed"`)
  - [ ] Full Access Script (`runtime: "script"`, `trust: "full"`)

## Summary of Changes

Describe what this widget does (or what changed in this update):

## Checklist (required)

- [ ] Folder name under `widgets/` exactly matches `widget.json` `id`
- [ ] Tested locally in Lintel on Windows
- [ ] `listing.json` is complete with accurate author, license, and description
- [ ] No hardcoded API keys, personal tokens, or private paths
- [ ] All JavaScript files (if any) are human-readable (not minified or obfuscated)
- [ ] Version was bumped in `widget.json` if updating an existing widget
- [ ] `npm run check` passes locally

## Extra Section — Required ONLY for `script.trust: "full"`

> Full-access widgets can read/write arbitrary files, spawn processes, and access unrestricted networking. They undergo mandatory line-by-line review.

- **Why is `sandboxed` not sufficient?** (must also be in `listing.json#fullAccessReason`):
- **External processes / commands invoked**:
- **Local files / folders read or written**:
- **Network hosts contacted (if any)**:
