#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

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

async function pruneRemovedWidgets(s3, bucket, activeWidgetIds) {
  const staleKeys = [];
  let continuationToken;

  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: "v1/packages/",
        ContinuationToken: continuationToken,
      })
    );

    for (const obj of page.Contents || []) {
      const key = obj.Key;
      if (!key) continue;
      // Key format: v1/packages/<widgetId>/<version>/<filename>
      const parts = key.split("/");
      const widgetId = parts[2];
      if (widgetId && !activeWidgetIds.has(widgetId)) {
        staleKeys.push(key);
      }
    }

    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (continuationToken);

  if (staleKeys.length === 0) return;

  for (let i = 0; i < staleKeys.length; i += 1000) {
    const batch = staleKeys.slice(i, i + 1000).map((Key) => ({ Key }));
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: batch, Quiet: false },
      })
    );
    for (const { Key } of batch) {
      console.log(`DELETED  ${Key}`);
    }
  }

  console.log(`Pruned ${staleKeys.length} object(s) for removed widget(s).`);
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

  const registryPath = path.join(DIST_DIR, "v1", "registry.json");
  const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  const activeWidgetIds = new Set((registry.widgets || []).map((w) => w.id));
  await pruneRemovedWidgets(s3, bucket, activeWidgetIds);

  console.log(`\nSynced ${ordered.length} object(s) to R2 bucket "${bucket}".`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
