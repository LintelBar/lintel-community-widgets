#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";

const ROOT = process.cwd();
const WIDGETS_DIR = path.join(ROOT, "widgets");
const DIST_DIR = path.join(ROOT, "dist");
const V1_DIR = path.join(DIST_DIR, "v1");
const PACKAGES_DIR = path.join(V1_DIR, "packages");

const PREVIEW_FILENAMES = ["preview.png", "preview.webp", "preview.jpg", "preview.jpeg"];
const SCREENSHOT_PATTERN = /^screenshot-([1-3])\.(png|webp|jpg|jpeg)$/;
const isMetaOnly = (rel) => rel === "listing.json" || PREVIEW_FILENAMES.includes(rel) || SCREENSHOT_PATTERN.test(rel);
const FIXED_ZIP_DATE = new Date("2025-01-01T00:00:00.000Z");

const PUBLIC_URL = (process.env.R2_PUBLIC_URL || "https://registry.lintel.klemer.dev").replace(/\/+$/, "");
const REPO_URL = (process.env.GITHUB_REPO_URL || "https://github.com/LintelBar/lintel-community-widgets").replace(/\/+$/, "");

function git(args, fallback = "") {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return fallback;
  }
}

function listFilesSorted(dir, baseDir = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(baseDir, full).replace(/\\/g, "/");
    if (entry.isDirectory()) listFilesSorted(full, baseDir, out);
    else if (entry.isFile()) out.push({ full, rel, size: fs.statSync(full).size });
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function computeRiskLevel(manifest) {
  if (manifest.runtime === "declarative") return "low";
  if (manifest.script?.trust === "full") return "critical";
  const caps = new Set((manifest.permissions || []).map((p) => p.capability));
  if (caps.has("fs.read") && (caps.has("http.get") || caps.has("http.post"))) return "high";
  return "medium";
}

async function buildWidget(folder, headCommit) {
  const widgetDir = path.join(WIDGETS_DIR, folder);
  const manifest = JSON.parse(fs.readFileSync(path.join(widgetDir, "widget.json"), "utf8").replace(/^\uFEFF/, ""));
  const listing = JSON.parse(fs.readFileSync(path.join(widgetDir, "listing.json"), "utf8").replace(/^\uFEFF/, ""));

  const allFiles = listFilesSorted(widgetDir);
  const packageFiles = allFiles.filter((f) => !isMetaOnly(f.rel));
  const previewFile = allFiles.find((f) => PREVIEW_FILENAMES.includes(f.rel)) || null;

  // Deterministic zip with <id>/ top-level folder (matches WidgetPackageImporter.cs)
  const zip = new JSZip();
  for (const f of packageFiles) {
    const data = fs.readFileSync(f.full);
    zip.file(`${manifest.id}/${f.rel}`, data, {
      date: FIXED_ZIP_DATE,
      unixPermissions: "644",
    });
  }

  const zipBuffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
    platform: "UNIX",
  });

  const sha256 = crypto.createHash("sha256").update(zipBuffer).digest("hex");
  const versionDir = path.join(PACKAGES_DIR, manifest.id, manifest.version);
  fs.mkdirSync(versionDir, { recursive: true });

  const zipFilename = `${manifest.id}-${manifest.version}.zip`;
  fs.writeFileSync(path.join(versionDir, zipFilename), zipBuffer);

  let previewUrl = null;
  if (previewFile) {
    fs.copyFileSync(previewFile.full, path.join(versionDir, previewFile.rel));
    previewUrl = `${PUBLIC_URL}/v1/packages/${manifest.id}/${manifest.version}/${previewFile.rel}`;
  }

  const screenshots = allFiles
    .filter((f) => SCREENSHOT_PATTERN.test(f.rel))
    .sort((a, b) => Number(SCREENSHOT_PATTERN.exec(a.rel)[1]) - Number(SCREENSHOT_PATTERN.exec(b.rel)[1]))
    .slice(0, 3)
    .map((f) => {
      fs.copyFileSync(f.full, path.join(versionDir, f.rel));
      return `${PUBLIC_URL}/v1/packages/${manifest.id}/${manifest.version}/${f.rel}`;
    });

  const commitSha =
    git(["log", "-n", "1", "--format=%H", "--", `widgets/${folder}`], headCommit) || headCommit || "main";
  const updatedAt =
    git(["log", "-n", "1", "--format=%cI", "--", `widgets/${folder}`], new Date().toISOString()) ||
    new Date().toISOString();

  const permissions = (manifest.permissions || []).map((p) => ({
    capability: p.capability,
    required: p.required !== false,
    hosts: p.scope?.hosts || [],
    paths: p.scope?.paths || [],
  }));

  const hosts = [...new Set(permissions.flatMap((p) => p.hosts))];
  const paths = [...new Set(permissions.flatMap((p) => p.paths))];
  const secrets = (manifest.secrets || []).map((s) => ({
    key: s.key,
    label: s.label,
    hosts: s.hosts || [],
  }));

  const trust = manifest.runtime === "script" ? (manifest.script?.trust || "sandboxed") : "none";

  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    apiVersion: manifest.apiVersion,
    category: manifest.category || "utilities",
    summary: manifest.summary || listing.description.slice(0, 120),
    description: listing.description,
    runtime: manifest.runtime,
    trust,
    riskLevel: computeRiskLevel(manifest),
    author: {
      name: listing.author.name,
      github: listing.author.github,
      url: listing.author.url || `https://github.com/${listing.author.github}`,
    },
    tags: listing.tags || [],
    license: listing.license,
    homepage: listing.homepage || null,
    minLintelVersion: listing.minLintelVersion || null,
    fullAccessReason: listing.fullAccessReason || null,
    permissions,
    hosts,
    paths,
    secrets,
    settingsCount: manifest.settings?.fields?.length || 0,
    files: packageFiles.map((f) => ({ path: f.rel, sizeBytes: f.size })),
    downloadUrl: `${PUBLIC_URL}/v1/packages/${manifest.id}/${manifest.version}/${zipFilename}`,
    previewUrl,
    screenshots,
    sha256,
    sizeBytes: zipBuffer.length,
    sourceUrl: `${REPO_URL}/tree/${commitSha}/widgets/${manifest.id}`,
    commitSha,
    updatedAt,
  };
}

async function main() {
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(PACKAGES_DIR, { recursive: true });

  const revokedPath = path.join(ROOT, "revoked.json");
  const revoked = fs.existsSync(revokedPath)
    ? JSON.parse(fs.readFileSync(revokedPath, "utf8"))
    : { schemaVersion: 1, updatedAt: new Date().toISOString(), revoked: [] };

  const revokedIds = new Set(
    (revoked.revoked || []).filter((r) => !r.version && !r.sha256).map((r) => r.id)
  );

  const headCommit = process.env.GITHUB_SHA || git(["rev-parse", "HEAD"], "main");
  const folders = fs
    .readdirSync(WIDGETS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const widgets = [];
  for (const folder of folders) {
    if (revokedIds.has(folder)) {
      console.log(`SKIP  ${folder} (revoked)`);
      continue;
    }
    const entry = await buildWidget(folder, headCommit);
    widgets.push(entry);
    console.log(`BUILT ${entry.id}@${entry.version} (${entry.sizeBytes} bytes, sha256=${entry.sha256.slice(0, 12)}...)`);
  }

  const registry = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    commitSha: headCommit,
    repositoryUrl: REPO_URL,
    publicUrl: PUBLIC_URL,
    widgets,
  };

  fs.writeFileSync(path.join(V1_DIR, "registry.json"), JSON.stringify(registry, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(V1_DIR, "revoked.json"), JSON.stringify(revoked, null, 2) + "\n", "utf8");

  console.log(`\nBuilt registry with ${widgets.length} widget(s) in dist/v1/registry.json`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
