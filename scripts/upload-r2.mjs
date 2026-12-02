#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

const ROOT = process.cwd();
const DIST_DIR = path.join(ROOT, "dist");

function requireEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return val;
}

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".zip") return "application/zip";
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return "application/octet-stream";
}

function cacheControl(key) {
  if (key.startsWith("v1/packages/")) return "public, max-age=31536000, immutable";
  if (key === "v1/revoked.json") return "public, max-age=60";
  return "public, max-age=300";
}

function walk(dir, baseDir = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const key = path.relative(baseDir, full).replace(/\\/g, "/");
    if (entry.isDirectory()) walk(full, baseDir, out);
    else if (entry.isFile()) out.push({ full, key });
  }
  return out;
}

async function main() {
  if (!fs.existsSync(DIST_DIR)) {
    console.error("dist/ directory does not exist. Run `npm run build` first.");
    process.exit(1);
  }

  const accountId = requireEnv("R2_ACCOUNT_ID");
  const accessKeyId = requireEnv("R2_ACCESS_KEY_ID");
  const secretAccessKey = requireEnv("R2_SECRET_ACCESS_KEY");
  const bucket = requireEnv("R2_BUCKET_NAME");

  const s3 = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });

  const files = walk(DIST_DIR);
  // Upload packages first so registry.json only references already-uploaded objects.
  const ordered = [
    ...files.filter((f) => f.key.startsWith("v1/packages/")),
    ...files.filter((f) => !f.key.startsWith("v1/packages/")),
  ];

  for (const { full, key } of ordered) {
    const body = fs.readFileSync(full);
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType(full),
        CacheControl: cacheControl(key),
      })
    );
    console.log(`UPLOADED ${key} (${body.length} bytes)`);
  }

  console.log(`\nUploaded ${ordered.length} object(s) to R2 bucket "${bucket}".`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
