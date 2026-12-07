#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import * as acorn from "acorn";

const ROOT = process.cwd();
const WIDGETS_DIR = path.join(ROOT, "widgets");
const SCHEMA_PATH = path.join(ROOT, "scripts", "schema", "widget.schema.json");
const SCHEMA_URL = process.env.LINTEL_SCHEMA_URL || "https://lintel.klemer.dev/docs/schema/widget.schema.json";
const SCHEMA_FETCH_TIMEOUT_MS = 5000;

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_SCRIPT_TOTAL_BYTES = 256 * 1024;
const MAX_SCRIPT_FILES = 32;
const MAX_PACKAGE_BYTES = 10 * 1024 * 1024;
const MAX_PACKAGE_ENTRIES = 256;
const MAX_PACKAGE_DEPTH = 8;
const MAX_PREVIEW_BYTES = 1024 * 1024;

// Mirrors apps/desktop/src/Lintel.Core/Models/WidgetCatalog.cs
const RESERVED_NATIVE_IDS = new Set([
  "activeapp",
  "clock",
  "battery",
  "network",
  "volume",
  "media",
  "privacy",
  "memory",
  "cpu",
  "networktraffic",
  "disk",
  "uptime",
  "weather",
  "github",
  "aiusage",
  "gpu",
  "bluetooth",
  "keyboard",
  "focus",
  "breakreminder",
  "reminders",
  "finance",
  "clipboard",
  "systemtray",
  "notifications",
  "controlcenter",
]);

const KNOWN_CAPABILITIES = new Set([
  "system.cpu",
  "system.memory",
  "system.network",
  "system.disk",
  "system.uptime",
  "system.battery",
  "system.volume",
  "system.media",
  "system.gpu",
  "system.bluetooth",
  "system.privacy",
  "system.focus",
  "system.keyboard",
  "system.idle",
  "network.publicIp",
  "network.ping",
  "location.approximate",
  "weather",
  "http.get",
  "http.post",
  "fs.read",
  "media.control",
  "notifications",
  "images.remote",
]);

const NON_DATA_CAPABILITIES = new Set(["media.control", "http.post", "fs.read", "notifications", "images.remote"]);

// The published schema is the source of truth for capabilities. Merge every capability it
// declares (an `enum` on a `capability` property, or names documented in its description) so
// new Lintel capabilities are accepted without having to update this hard-coded list.
const CAPABILITY_NAME_PATTERN = /\b(?!ctx\.)[a-z][a-zA-Z]*\.[a-z][a-zA-Z]*\b/g;

function collectSchemaCapabilities(node, found = new Set()) {
  if (Array.isArray(node)) {
    for (const item of node) collectSchemaCapabilities(item, found);
    return found;
  }
  if (!node || typeof node !== "object") return found;
  const capability = node.properties?.capability;
  if (capability && typeof capability === "object") {
    for (const value of capability.enum || []) if (typeof value === "string") found.add(value);
    if (typeof capability.const === "string") found.add(capability.const);
    for (const match of String(capability.description || "").matchAll(CAPABILITY_NAME_PATTERN)) {
      found.add(match[0]);
    }
  }
  for (const value of Object.values(node)) collectSchemaCapabilities(value, found);
  return found;
}

const FORBIDDEN_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".bat",
  ".cmd",
  ".ps1",
  ".psm1",
  ".msi",
  ".vbs",
  ".vbe",
  ".scr",
  ".com",
  ".sh",
  ".jar",
  ".wasm",
  ".node",
  ".so",
  ".dylib",
  ".zip",
]);

const PREVIEW_FILENAMES = new Set(["preview.png", "preview.webp", "preview.jpg", "preview.jpeg"]);
const SCREENSHOT_PATTERN = /^screenshot-([1-3])\.(png|webp|jpg|jpeg)$/;
const MAX_SCREENSHOTS = 3;
const META_ONLY_FILES = new Set([
  "listing.json",
  ...PREVIEW_FILENAMES,
  ...[1, 2, 3].flatMap((n) => ["png", "webp", "jpg", "jpeg"].map((ext) => `screenshot-${n}.${ext}`)),
]);

function hasImageSignature(filePath) {
  const buf = fs.readFileSync(filePath).subarray(0, 12);
  const png = buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const jpg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const webp = buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP";
  return png || jpg || webp;
}

const MAINTAINERS = new Set(
  (process.env.LINTEL_MAINTAINERS || "jaisonklemer")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

function parseArgs(argv) {
  const args = { widgets: [], baseRef: null, allowInfra: false, offline: process.env.LINTEL_SCHEMA_OFFLINE === "1" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--widget" && argv[i + 1]) {
      args.widgets.push(argv[++i]);
    } else if (a === "--base" && argv[i + 1]) {
      args.baseRef = argv[++i];
    } else if (a === "--allow-infra") {
      args.allowInfra = true;
    } else if (a === "--offline") {
      args.offline = true;
    }
  }
  return args;
}

async function loadWidgetSchema(offline) {
  if (!offline) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SCHEMA_FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(SCHEMA_URL, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if (res.ok) {
        const remote = await res.json();
        if (remote && typeof remote === "object" && remote.$schema && remote.properties) {
          console.log(`Schema: live (${SCHEMA_URL})`);
          return remote;
        }
      }
      console.warn(`Schema: live fetch from ${SCHEMA_URL} returned HTTP ${res.status}; falling back to local copy.`);
    } catch (err) {
      console.warn(`Schema: live fetch failed (${err.message}); falling back to local copy.`);
    } finally {
      clearTimeout(timer);
    }
  }

  console.log("Schema: local fallback (scripts/schema/widget.schema.json)");
  return JSON.parse(fs.readFileSync(SCHEMA_PATH, "utf8"));
}

function git(args, allowFail = false) {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (err) {
    if (allowFail) return null;
    throw err;
  }
}

function compareSemver(a, b) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim());
    if (!m) return null;
    return {
      major: Number(m[1]),
      minor: Number(m[2]),
      patch: Number(m[3]),
      pre: m[4] || null,
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return null;
  for (const key of ["major", "minor", "patch"]) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

function isValidHost(host) {
  if (typeof host !== "string" || host.length === 0 || host.length > 253) return false;
  if (/[/:\\\s@?*]/.test(host)) return false;
  return /^[a-zA-Z0-9.-]+$/.test(host);
}

function walkDir(dir, baseDir, depth, out, errors) {
  if (depth > MAX_PACKAGE_DEPTH) {
    errors.push(`Directory nesting exceeds max depth (${MAX_PACKAGE_DEPTH}).`);
    return;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(baseDir, full).replace(/\\/g, "/");
    if (entry.isSymbolicLink()) {
      errors.push(`Symbolic link is not allowed: ${rel}`);
      continue;
    }
    if (entry.name.startsWith(".")) {
      errors.push(`Hidden file or directory is not allowed in widget folder: ${rel}`);
      continue;
    }
    if (entry.name.includes(":")) {
      errors.push(`Invalid file name containing ':' : ${rel}`);
      continue;
    }
    if (entry.isDirectory()) {
      walkDir(full, baseDir, depth + 1, out, errors);
    } else if (entry.isFile()) {
      const stat = fs.statSync(full);
      out.push({ full, rel, size: stat.size });
    } else {
      errors.push(`Unsupported file type: ${rel}`);
    }
  }
}

function resolveModuleImport(fromRel, specifier) {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    return null;
  }
  const fromDir = path.posix.dirname(fromRel);
  const resolved = path.posix.normalize(path.posix.join(fromDir, specifier));
  if (resolved.startsWith("..") || resolved.startsWith("/")) return null;
  return resolved;
}

function validateListing(listingPath, manifest, errors) {
  if (!fs.existsSync(listingPath)) {
    errors.push("Missing required marketplace metadata file: listing.json");
    return null;
  }
  let listing;
  try {
    listing = JSON.parse(fs.readFileSync(listingPath, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    errors.push(`Invalid listing.json: ${err.message}`);
    return null;
  }
  if (!listing || typeof listing !== "object" || Array.isArray(listing)) {
    errors.push("listing.json must be a JSON object.");
    return null;
  }

  if (!listing.author || typeof listing.author !== "object") {
    errors.push("listing.json: author object is required.");
  } else {
    if (typeof listing.author.name !== "string" || listing.author.name.trim().length < 1 || listing.author.name.length > 80) {
      errors.push("listing.json: author.name must be 1..80 characters.");
    }
    if (typeof listing.author.github !== "string" || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(listing.author.github)) {
      errors.push("listing.json: author.github must be a valid GitHub username.");
    }
    if (listing.author.url !== undefined && (typeof listing.author.url !== "string" || !/^https:\/\//.test(listing.author.url))) {
      errors.push("listing.json: author.url must be an https:// URL.");
    }
  }

  if (typeof listing.description !== "string" || listing.description.trim().length < 10 || listing.description.length > 2000) {
    errors.push("listing.json: description must be 10..2000 characters.");
  }

  if (typeof listing.license !== "string" || listing.license.trim().length < 1 || listing.license.length > 64) {
    errors.push("listing.json: license (e.g. MIT, Apache-2.0) is required.");
  }

  if (listing.tags !== undefined) {
    if (!Array.isArray(listing.tags) || listing.tags.length > 8) {
      errors.push("listing.json: tags must be an array of at most 8 lowercase tags.");
    } else {
      for (const tag of listing.tags) {
        if (typeof tag !== "string" || !/^[a-z0-9][a-z0-9-]{0,23}$/.test(tag)) {
          errors.push(`listing.json: invalid tag "${tag}" (use lowercase letters, digits, hyphens, max 24 chars).`);
        }
      }
    }
  }

  for (const field of ["homepage", "repository"]) {
    if (listing[field] !== undefined && (typeof listing[field] !== "string" || !/^https:\/\//.test(listing[field]))) {
      errors.push(`listing.json: ${field} must be an https:// URL.`);
    }
  }

  if (listing.minLintelVersion !== undefined && (typeof listing.minLintelVersion !== "string" || !/^\d+\.\d+\.\d+/.test(listing.minLintelVersion))) {
    errors.push("listing.json: minLintelVersion must be a semver string (e.g. 0.1.0).");
  }

  const isFullTrust = manifest?.runtime === "script" && manifest?.script?.trust === "full";
  if (isFullTrust) {
    if (typeof listing.fullAccessReason !== "string" || listing.fullAccessReason.trim().length < 20) {
      errors.push("listing.json: fullAccessReason (>= 20 chars) is required when script.trust is 'full'.");
    }
  }

  return listing;
}

function validateScripts(widgetDir, manifest, packageFiles, errors) {
  const scriptFiles = packageFiles
    .filter((f) => f.rel.endsWith(".js") || f.rel.endsWith(".mjs"))
    .sort((a, b) => a.rel.localeCompare(b.rel));

  if (manifest.runtime !== "script") {
    if (scriptFiles.length > 0) {
      errors.push(`Declarative widgets must not include JS files: ${scriptFiles.map((f) => f.rel).join(", ")}`);
    }
    return;
  }

  if (scriptFiles.length > MAX_SCRIPT_FILES) {
    errors.push(`Script package exceeds max script file count (${MAX_SCRIPT_FILES}).`);
  }

  const totalScriptBytes = scriptFiles.reduce((sum, f) => sum + f.size, 0);
  if (totalScriptBytes > MAX_SCRIPT_TOTAL_BYTES) {
    errors.push(`Script files total ${totalScriptBytes} bytes, exceeding ${MAX_SCRIPT_TOTAL_BYTES} bytes (256 KiB).`);
  }

  const entry = manifest.script?.entry?.replace(/\\/g, "/");
  const scriptMap = new Map();
  for (const file of scriptFiles) {
    scriptMap.set(file.rel, fs.readFileSync(file.full, "utf8").replace(/^\uFEFF/, ""));
  }

  if (!entry || !scriptMap.has(entry)) {
    errors.push(`Declared script.entry "${entry}" was not found in the widget package.`);
    return;
  }

  for (const [rel, source] of scriptMap.entries()) {
    let ast;
    try {
      ast = acorn.parse(source, { ecmaVersion: "latest", sourceType: "module" });
    } catch (err) {
      errors.push(`JavaScript syntax error in ${rel}: ${err.message}`);
      continue;
    }

    if (rel === entry) {
      const hasDefaultExport = ast.body.some(
        (node) =>
          node.type === "ExportDefaultDeclaration" ||
          (node.type === "ExportNamedDeclaration" &&
            node.specifiers?.some((s) => s.exported?.name === "default"))
      );
      if (!hasDefaultExport) {
        errors.push(`Entry script "${entry}" must export a default widget (export default defineWidget({...})).`);
      }
    }

    // Walk AST to forbid dynamic import() and verify all static imports stay inside the package.
    const stack = [ast];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;

      if (node.type === "ImportExpression") {
        errors.push(`Dynamic import() is not allowed in ${rel}.`);
      }

      if (
        (node.type === "ImportDeclaration" ||
          node.type === "ExportNamedDeclaration" ||
          node.type === "ExportAllDeclaration") &&
        node.source?.value
      ) {
        const spec = String(node.source.value);
        const resolved = resolveModuleImport(rel, spec);
        if (!resolved || !scriptMap.has(resolved)) {
          errors.push(`Unresolved or out-of-package import "${spec}" in ${rel}.`);
        }
      }

      for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
          for (const item of value) {
            if (item && typeof item.type === "string") stack.push(item);
          }
        } else if (value && typeof value.type === "string") {
          stack.push(value);
        }
      }
    }
  }
}

function validateCrossFieldRules(folderName, manifest, errors) {
  if (manifest.id !== folderName) {
    errors.push(`Folder name "${folderName}" must exactly match manifest id "${manifest.id}".`);
  }

  if (RESERVED_NATIVE_IDS.has(manifest.id.toLowerCase())) {
    errors.push(`Widget id "${manifest.id}" is reserved for a native Lintel widget.`);
  }

  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)) {
    errors.push(`Marketplace requires semver version (e.g. 1.0.0); got "${manifest.version}".`);
  }

  const declaredCaps = new Map();
  for (const perm of manifest.permissions || []) {
    if (!KNOWN_CAPABILITIES.has(perm.capability)) {
      errors.push(`Unknown capability "${perm.capability}" in permissions.`);
    }
    if (declaredCaps.has(perm.capability)) {
      errors.push(`Duplicate permission capability "${perm.capability}".`);
    }
    declaredCaps.set(perm.capability, perm);

    if (perm.capability === "http.get" || perm.capability === "http.post" || perm.capability === "network.ping") {
      const hosts = perm.scope?.hosts || [];
      for (const host of hosts) {
        if (!isValidHost(host)) {
          errors.push(`Invalid host "${host}" in ${perm.capability} scope.hosts (use exact hostname without scheme or path).`);
        }
      }
    }
  }

  // Every data source capability must be declared in permissions
  if (manifest.data && typeof manifest.data === "object") {
    for (const [key, source] of Object.entries(manifest.data)) {
      if (NON_DATA_CAPABILITIES.has(source.capability)) {
        errors.push(`Capability "${source.capability}" in data.${key} cannot be used as a declarative data source.`);
      }
      if (!declaredCaps.has(source.capability)) {
        errors.push(`data.${key} uses capability "${source.capability}" which is missing from permissions[].`);
      }
      if (source.capability === "http.get" && source.params?.url) {
        try {
          const parsed = new URL(source.params.url);
          if (parsed.protocol !== "https:") {
            errors.push(`data.${key}.params.url must use https://.`);
          }
          const allowedHosts = declaredCaps.get("http.get")?.scope?.hosts || [];
          if (!allowedHosts.includes(parsed.hostname)) {
            errors.push(`data.${key}.params.url host "${parsed.hostname}" must be listed in http.get scope.hosts.`);
          }
        } catch {
          if (!String(source.params.url).includes("{settings.")) {
            errors.push(`data.${key}.params.url is not a valid HTTPS URL.`);
          }
        }
      }
    }
  }

  // Every secret host must be authorized in http.get or http.post scope.hosts
  const httpHosts = new Set([
    ...(declaredCaps.get("http.get")?.scope?.hosts || []),
    ...(declaredCaps.get("http.post")?.scope?.hosts || []),
  ]);
  const secretKeys = new Set();
  for (const secret of manifest.secrets || []) {
    if (secretKeys.has(secret.key)) {
      errors.push(`Duplicate secret key "${secret.key}".`);
    }
    secretKeys.add(secret.key);
    for (const host of secret.hosts || []) {
      if (!isValidHost(host)) {
        errors.push(`Invalid host "${host}" in secrets[${secret.key}].hosts.`);
      } else if (!httpHosts.has(host)) {
        errors.push(`Secret "${secret.key}" host "${host}" must also appear in http.get or http.post permissions[].scope.hosts.`);
      }
    }
  }
}

function validatePrRules(baseRef, allowInfra, errors) {
  const diffRaw = git(["diff", "--name-status", `${baseRef}...HEAD`], true);
  if (!diffRaw) return { changedWidgetIds: [] };

  const lines = diffRaw.split(/\r?\n/).filter(Boolean);
  const changedWidgets = new Set();
  const nonWidgetFiles = [];

  for (const line of lines) {
    const parts = line.split("\t");
    const status = parts[0];
    const filePath = parts[parts.length - 1].replace(/\\/g, "/");
    if (filePath.startsWith("widgets/")) {
      const seg = filePath.split("/")[1];
      if (seg) changedWidgets.add(seg);
    } else if (status !== "D" || !filePath.startsWith("widgets/")) {
      nonWidgetFiles.push(filePath);
    }
  }

  const prAuthor = (process.env.PR_AUTHOR || "").trim().toLowerCase();
  const isMaintainer = prAuthor && MAINTAINERS.has(prAuthor);

  if (!allowInfra && !isMaintainer && changedWidgets.size > 0 && nonWidgetFiles.length > 0) {
    errors.push(
      `Widget PRs must only modify files under widgets/<id>/. Disallowed paths: ${nonWidgetFiles.join(", ")}`
    );
  }

  for (const widgetId of changedWidgets) {
    const baseManifestRaw = git(["show", `${baseRef}:widgets/${widgetId}/widget.json`], true);
    if (!baseManifestRaw) continue; // Brand-new widget

    const baseListingRaw = git(["show", `${baseRef}:widgets/${widgetId}/listing.json`], true);
    const currentManifestPath = path.join(WIDGETS_DIR, widgetId, "widget.json");
    if (!fs.existsSync(currentManifestPath)) {
      if (!isMaintainer) {
        errors.push(`Deleting published widget "${widgetId}" requires a maintainer.`);
      }
      continue;
    }

    // Ownership check
    if (baseListingRaw && prAuthor && !isMaintainer) {
      try {
        const baseListing = JSON.parse(baseListingRaw);
        const owner = String(baseListing.author?.github || "").toLowerCase();
        if (owner && owner !== prAuthor) {
          errors.push(
            `Ownership check failed for "${widgetId}": only original author "@${owner}" (or a maintainer) can update this widget, got "@${prAuthor}".`
          );
        }
      } catch {
        // Ignore parse error on base listing
      }
    }

    // Semver bump check when any package file changed
    try {
      const baseManifest = JSON.parse(baseManifestRaw);
      const currentManifest = JSON.parse(fs.readFileSync(currentManifestPath, "utf8").replace(/^\uFEFF/, ""));
      const widgetDiff = git(["diff", "--name-only", `${baseRef}...HEAD`, "--", `widgets/${widgetId}`], true) || "";
      const changedPackageFiles = widgetDiff
        .split(/\r?\n/)
        .filter(Boolean)
        .filter((f) => {
          const name = path.posix.basename(f);
          return !META_ONLY_FILES.has(name);
        });

      if (changedPackageFiles.length > 0) {
        const cmp = compareSemver(currentManifest.version, baseManifest.version);
        if (cmp === null || cmp <= 0) {
          errors.push(
            `Widget "${widgetId}" package files changed, so version must increase above published "${baseManifest.version}" (got "${currentManifest.version}").`
          );
        }
      }
    } catch {
      // Manifest errors will already be reported
    }
  }

  return { changedWidgetIds: [...changedWidgets] };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const schema = await loadWidgetSchema(args.offline);
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const validateSchema = ajv.compile(schema);
  for (const cap of collectSchemaCapabilities(schema)) KNOWN_CAPABILITIES.add(cap);

  const globalErrors = [];
  if (args.baseRef) {
    validatePrRules(args.baseRef, args.allowInfra, globalErrors);
  }

  if (!fs.existsSync(WIDGETS_DIR)) {
    console.error("Missing widgets/ directory.");
    process.exit(1);
  }

  const allFolders = fs
    .readdirSync(WIDGETS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const targets = args.widgets.length > 0 ? args.widgets : allFolders;
  let totalFailures = globalErrors.length;

  for (const err of globalErrors) {
    console.error(`[GLOBAL] ${err}`);
  }

  for (const folder of targets) {
    const widgetDir = path.join(WIDGETS_DIR, folder);
    const errors = [];

    if (!fs.existsSync(widgetDir)) {
      errors.push(`Widget directory not found: widgets/${folder}`);
    } else {
      const files = [];
      walkDir(widgetDir, widgetDir, 0, files, errors);

      const packageFiles = files.filter((f) => !META_ONLY_FILES.has(f.rel));
      const previewFiles = files.filter((f) => PREVIEW_FILENAMES.has(f.rel));

      if (previewFiles.length > 1) {
        errors.push(`Only one preview image is allowed; found: ${previewFiles.map((f) => f.rel).join(", ")}`);
      }
      for (const p of previewFiles) {
        if (p.size > MAX_PREVIEW_BYTES) {
          errors.push(`Preview image ${p.rel} exceeds 1 MiB (${p.size} bytes).`);
        }
      }

      const screenshotFiles = files.filter((f) => SCREENSHOT_PATTERN.test(f.rel));
      if (screenshotFiles.length > MAX_SCREENSHOTS) {
        errors.push(`At most ${MAX_SCREENSHOTS} screenshots are allowed; found ${screenshotFiles.length}.`);
      }
      const screenshotSlots = new Map();
      for (const s of screenshotFiles) {
        const slot = SCREENSHOT_PATTERN.exec(s.rel)[1];
        if (screenshotSlots.has(slot)) {
          errors.push(`Duplicate screenshot slot ${slot}: ${screenshotSlots.get(slot)} and ${s.rel}.`);
        }
        screenshotSlots.set(slot, s.rel);
        if (s.size > MAX_PREVIEW_BYTES) {
          errors.push(`Screenshot ${s.rel} exceeds 1 MiB (${s.size} bytes).`);
        }
      }
      for (const img of [...previewFiles, ...screenshotFiles]) {
        if (!hasImageSignature(path.join(widgetDir, img.rel))) {
          errors.push(`${img.rel} is not a valid PNG, WebP, or JPEG image.`);
        }
      }

      if (packageFiles.length > MAX_PACKAGE_ENTRIES) {
        errors.push(`Package has ${packageFiles.length} entries (max ${MAX_PACKAGE_ENTRIES}).`);
      }
      const totalPackageBytes = packageFiles.reduce((s, f) => s + f.size, 0);
      if (totalPackageBytes > MAX_PACKAGE_BYTES) {
        errors.push(`Package expanded size (${totalPackageBytes} bytes) exceeds 10 MiB.`);
      }

      for (const f of packageFiles) {
        const ext = path.extname(f.rel).toLowerCase();
        if (FORBIDDEN_EXTENSIONS.has(ext)) {
          errors.push(`Forbidden binary or executable file inside package: ${f.rel}`);
        }
      }

      const manifestPath = path.join(widgetDir, "widget.json");
      let manifest = null;
      if (!fs.existsSync(manifestPath)) {
        errors.push("Missing required widget.json.");
      } else {
        const rawBytes = fs.readFileSync(manifestPath);
        if (rawBytes.length > MAX_MANIFEST_BYTES) {
          errors.push(`widget.json exceeds 64 KiB (${rawBytes.length} bytes).`);
        } else {
          try {
            manifest = JSON.parse(rawBytes.toString("utf8").replace(/^\uFEFF/, ""));
          } catch (err) {
            errors.push(`Invalid widget.json syntax: ${err.message}`);
          }
        }
      }

      if (manifest) {
        const valid = validateSchema(manifest);
        if (!valid) {
          for (const e of validateSchema.errors || []) {
            errors.push(`Schema error at ${e.instancePath || "/"}: ${e.message}`);
          }
        }
        validateCrossFieldRules(folder, manifest, errors);
        validateScripts(widgetDir, manifest, packageFiles, errors);
      }

      validateListing(path.join(widgetDir, "listing.json"), manifest, errors);
    }

    if (errors.length > 0) {
      totalFailures += errors.length;
      console.error(`FAIL  widgets/${folder}`);
      for (const err of errors) console.error(`  - ${err}`);
    } else {
      console.log(`PASS  widgets/${folder}`);
    }
  }

  if (totalFailures > 0) {
    console.error(`\nValidation failed with ${totalFailures} error(s).`);
    process.exit(1);
  }
  console.log(`\nValidated ${targets.length} widget(s) successfully.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
