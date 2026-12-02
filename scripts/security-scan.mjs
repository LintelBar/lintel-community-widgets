#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import * as acorn from "acorn";

const ROOT = process.cwd();
const WIDGETS_DIR = path.join(ROOT, "widgets");

const SENSITIVE_PATH_PATTERNS = [
  /\.ssh/i,
  /\.aws/i,
  /\.kube/i,
  /\.gnupg/i,
  /\.env(\b|$)/i,
  /id_rsa|id_ed25519/i,
  /login\s*data/i,
  /\bcookies\b/i,
  /credentials/i,
  /google[\\/]chrome/i,
  /microsoft[\\/]edge/i,
  /mozilla[\\/]firefox/i,
  /wallet\.dat/i,
];

const BLOCKED_GLOBALS = new Set(["eval", "Function", "WebAssembly"]);

function parseArgs(argv) {
  const args = { widgets: [], jsonOut: null, mdOut: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--widget" && argv[i + 1]) args.widgets.push(argv[++i]);
    else if (a === "--json" && argv[i + 1]) args.jsonOut = argv[++i];
    else if (a === "--markdown" && argv[i + 1]) args.mdOut = argv[++i];
  }
  return args;
}

function listFiles(dir, baseDir = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(baseDir, full).replace(/\\/g, "/");
    if (entry.isDirectory()) listFiles(full, baseDir, out);
    else if (entry.isFile()) out.push({ full, rel });
  }
  return out;
}

function getMemberChain(node) {
  const parts = [];
  let cur = node;
  while (cur) {
    if (cur.type === "MemberExpression") {
      if (!cur.computed && cur.property?.type === "Identifier") {
        parts.unshift(cur.property.name);
      } else if (cur.computed && cur.property?.type === "Literal") {
        parts.unshift(String(cur.property.value));
      } else {
        parts.unshift("[computed]");
      }
      cur = cur.object;
    } else if (cur.type === "Identifier") {
      parts.unshift(cur.name);
      break;
    } else {
      break;
    }
  }
  return parts.join(".");
}

function extractFirstStringArg(callNode) {
  const arg = callNode.arguments?.[0];
  if (!arg) return null;
  if (arg.type === "Literal" && typeof arg.value === "string") return arg.value;
  if (arg.type === "TemplateLiteral" && arg.quasis?.length) {
    return arg.quasis.map((q) => q.value.raw).join("${...}");
  }
  return null;
}

function checkObfuscation(rel, source, blockers, warnings) {
  const lines = source.split(/\r?\n/);
  let longCodeLines = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("//") || line.startsWith("*")) continue;
    if (line.length > 420) {
      longCodeLines++;
    }
  }

  if (source.length > 1200 && lines.length < 10) {
    blockers.push(`${rel}: appears minified (single-line or near-single-line bundle). Community scripts must be human-readable.`);
  } else if (longCodeLines >= 3) {
    blockers.push(`${rel}: contains ${longCodeLines} excessively long lines (> 420 chars); minified/bundled scripts are not allowed.`);
  }

  const hexEscapeCount = (source.match(/\\x[0-9a-fA-F]{2}/g) || []).length;
  const unicodeEscapeCount = (source.match(/\\u[0-9a-fA-F]{4}/g) || []).length;
  if (hexEscapeCount >= 12 || unicodeEscapeCount >= 25) {
    blockers.push(`${rel}: high density of hex/unicode string escapes (${hexEscapeCount} \\x, ${unicodeEscapeCount} \\u) looks obfuscated.`);
  }

  const base64Blobs = source.match(/[A-Za-z0-9+/]{120,}={0,2}/g) || [];
  if (base64Blobs.length > 0) {
    warnings.push(`${rel}: contains ${base64Blobs.length} long base64-like literal(s); verify manually.`);
  }
}

function scanScript(rel, source, blockers, warnings, inventory) {
  checkObfuscation(rel, source, blockers, warnings);

  let ast;
  try {
    ast = acorn.parse(source, { ecmaVersion: "latest", sourceType: "module", locations: true });
  } catch (err) {
    blockers.push(`${rel}: failed to parse JS (${err.message}).`);
    return;
  }

  const stack = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;

    if (node.type === "CallExpression") {
      const chain = getMemberChain(node.callee);
      const line = node.loc?.start?.line ?? 0;

      if (BLOCKED_GLOBALS.has(chain) || chain.endsWith(".eval") || chain.endsWith(".Function")) {
        blockers.push(`${rel}:${line}: blocked dynamic code execution call "${chain}()".`);
      }

      if (chain === "atob" || chain.endsWith(".atob")) {
        warnings.push(`${rel}:${line}: uses atob() decoding — review decoded payload.`);
      }

      if (/^ctx\.process\.(run|spawn|kill|output)$/.test(chain)) {
        const target = extractFirstStringArg(node);
        inventory.processCalls.push({
          file: rel,
          line,
          api: chain,
          target: target || "(dynamic)",
        });
      } else if (/^ctx\.fs\.(read|write|list|watch|unwatch)$/.test(chain)) {
        const target = extractFirstStringArg(node);
        inventory.fsCalls.push({
          file: rel,
          line,
          api: chain,
          target: target || "(dynamic)",
        });
      } else if (/^ctx\.http\.(get|post|request)$/.test(chain)) {
        const target = extractFirstStringArg(node);
        inventory.httpCalls.push({
          file: rel,
          line,
          api: chain,
          target: target || "(dynamic)",
        });
      } else if (/^ctx\.secret$/.test(chain)) {
        const target = extractFirstStringArg(node);
        inventory.secretCalls.push({ file: rel, line, key: target || "(dynamic)" });
      }
    }

    if (node.type === "NewExpression") {
      const chain = getMemberChain(node.callee);
      const line = node.loc?.start?.line ?? 0;
      if (chain === "Function" || chain.endsWith(".Function")) {
        blockers.push(`${rel}:${line}: blocked "new Function()" dynamic code execution.`);
      }
    }

    if (node.type === "Literal" && typeof node.value === "string") {
      const urlMatches = node.value.match(/https?:\/\/[^\s"'`<>]+/gi) || [];
      for (const u of urlMatches) {
        inventory.urls.add(u);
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

function collectManifestActions(manifest) {
  const actions = [];
  if (manifest.bar?.action) actions.push({ where: "bar.action", value: manifest.bar.action });
  const walkItems = (items, prefix) => {
    if (!Array.isArray(items)) return;
    items.forEach((item, idx) => {
      if (item?.action) actions.push({ where: `${prefix}[${idx}].action`, value: item.action });
      if (Array.isArray(item?.items)) walkItems(item.items, `${prefix}[${idx}].items`);
      if (Array.isArray(item?.tabs)) {
        item.tabs.forEach((tab, tIdx) => walkItems(tab?.children, `${prefix}[${idx}].tabs[${tIdx}].children`));
      }
    });
  };
  walkItems(manifest.popover?.items, "popover.items");
  return actions;
}

function scanWidget(folder) {
  const dir = path.join(WIDGETS_DIR, folder);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "widget.json"), "utf8").replace(/^\uFEFF/, ""));
  const listingPath = path.join(dir, "listing.json");
  const listing = fs.existsSync(listingPath)
    ? JSON.parse(fs.readFileSync(listingPath, "utf8").replace(/^\uFEFF/, ""))
    : null;

  const blockers = [];
  const warnings = [];
  const inventory = {
    processCalls: [],
    fsCalls: [],
    httpCalls: [],
    secretCalls: [],
    urls: new Set(),
    actions: collectManifestActions(manifest),
  };

  // Inspect manifest actions (open: / copy:)
  for (const act of inventory.actions) {
    if (act.value.startsWith("open:")) {
      const target = act.value.slice("open:".length).trim();
      if (!target.startsWith("https://") && !target.startsWith("http://") && !target.startsWith("{")) {
        blockers.push(`${act.where}: open: action must target http(s):// URL (got "${target}").`);
      } else if (target.startsWith("http://")) {
        warnings.push(`${act.where}: uses non-HTTPS open: URL "${target}".`);
      }
      if (/^https?:\/\//i.test(target)) inventory.urls.add(target);
    }
    if (act.value.startsWith("copy:")) {
      const text = act.value.slice("copy:".length);
      if (/\b(powershell|cmd\.exe|curl\s+.*\|\s*sh|iex\s*\(|invoke-expression)\b/i.test(text)) {
        warnings.push(`${act.where}: copy: action contains shell-like command text — verify it is not clipboard poisoning.`);
      }
    }
  }

  // Inspect permissions & exfiltration patterns
  const perms = manifest.permissions || [];
  const caps = new Set(perms.map((p) => p.capability));
  const hasFsRead = caps.has("fs.read");
  const hasHttp = caps.has("http.get") || caps.has("http.post");

  const hosts = [];
  const paths = [];
  for (const p of perms) {
    for (const h of p.scope?.hosts || []) hosts.push(h);
    for (const sp of p.scope?.paths || []) {
      paths.push(sp);
      if (SENSITIVE_PATH_PATTERNS.some((re) => re.test(sp))) {
        warnings.push(`fs.read scope.paths targets potentially sensitive path: "${sp}".`);
      }
    }
  }

  if (hasFsRead && hasHttp) {
    warnings.push("Combines fs.read with http.get/http.post — verify local file contents are not exfiltrated.");
  }

  for (const secret of manifest.secrets || []) {
    for (const h of secret.hosts || []) {
      if (/^(localhost|127\.|10\.|192\.168\.|\d+\.\d+\.\d+\.\d+)/i.test(h)) {
        blockers.push(`Secret "${secret.key}" cannot target loopback or raw IP host "${h}".`);
      }
    }
  }

  // Scan JS files
  const files = listFiles(dir);
  const scriptFiles = files.filter((f) => f.rel.endsWith(".js") || f.rel.endsWith(".mjs"));
  for (const f of scriptFiles) {
    const source = fs.readFileSync(f.full, "utf8").replace(/^\uFEFF/, "");
    scanScript(f.rel, source, blockers, warnings, inventory);
  }

  // Determine tier, risk level, and PR labels
  const runtime = manifest.runtime;
  const trust = runtime === "script" ? (manifest.script?.trust || "sandboxed") : "none";

  let tier = "declarative";
  let riskLevel = "low";
  const labels = [];

  if (runtime === "declarative") {
    tier = "declarative";
    riskLevel = warnings.length > 0 ? "medium" : "low";
    labels.push("tier:declarative");
  } else if (trust === "full") {
    tier = "full-access";
    riskLevel = "critical";
    labels.push("tier:full-access", "risk:critical");
    if (inventory.processCalls.length > 0 && inventory.httpCalls.length > 0) {
      warnings.push("Full-access widget uses BOTH process execution and HTTP calls — requires extra scrutiny.");
    }
  } else {
    tier = "sandboxed";
    const sensitiveFs = paths.some((sp) => SENSITIVE_PATH_PATTERNS.some((re) => re.test(sp)));
    if ((hasFsRead && hasHttp) || sensitiveFs) {
      riskLevel = "high";
      labels.push("tier:sandboxed", "risk:high");
    } else {
      riskLevel = "medium";
      labels.push("tier:sandboxed");
    }
  }

  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    runtime,
    trust,
    tier,
    riskLevel,
    labels,
    permissions: perms.map((p) => p.capability),
    hosts: [...new Set(hosts)],
    paths: [...new Set(paths)],
    secrets: (manifest.secrets || []).map((s) => ({ key: s.key, hosts: s.hosts })),
    fullAccessReason: listing?.fullAccessReason || null,
    blockers,
    warnings,
    inventory: {
      processCalls: inventory.processCalls,
      fsCalls: inventory.fsCalls,
      httpCalls: inventory.httpCalls,
      secretCalls: inventory.secretCalls,
      urls: [...inventory.urls],
    },
  };
}

function renderMarkdown(results) {
  const lines = ["## Lintel Widget Security Audit Report", ""];
  for (const r of results) {
    const badge =
      r.riskLevel === "critical"
        ? "🔴 CRITICAL (`trust: \"full\"`)"
        : r.riskLevel === "high"
          ? "🟠 HIGH"
          : r.riskLevel === "medium"
            ? "🟡 MEDIUM"
            : "🟢 LOW";

    lines.push(`### \`${r.id}\` v${r.version} — ${badge}`);
    lines.push("");
    lines.push("| Field | Value |");
    lines.push("|---|---|");
    lines.push(`| Runtime / Trust | \`${r.runtime}\`${r.runtime === "script" ? ` (\`${r.trust}\`)` : ""} |`);
    lines.push(`| Permissions | ${r.permissions.length ? r.permissions.map((p) => `\`${p}\``).join(", ") : "_None declared_"} |`);
    lines.push(`| Allowed HTTP Hosts | ${r.hosts.length ? r.hosts.map((h) => `\`${h}\``).join(", ") : "_None_"} |`);
    lines.push(`| Allowed FS Paths | ${r.paths.length ? r.paths.map((p) => `\`${p}\``).join(", ") : "_None_"} |`);
    lines.push(`| Secrets | ${r.secrets.length ? r.secrets.map((s) => `\`${s.key}\` → ${s.hosts.join(", ")}`).join("; ") : "_None_"} |`);
    lines.push("");

    if (r.trust === "full") {
      lines.push("> [!CAUTION]");
      lines.push("> **Full-Access Widget (`script.trust: \"full\"`)** — Mandatory line-by-line human review required before merge.");
      lines.push(`> **Author's justification:** ${r.fullAccessReason || "_Missing_"}`);
      lines.push("");
    }

    if (r.inventory.processCalls.length > 0) {
      lines.push("**Process execution calls detected:**");
      for (const c of r.inventory.processCalls) {
        lines.push(`- \`${c.file}:${c.line}\` — \`${c.api}(${c.target})\``);
      }
      lines.push("");
    }

    if (r.inventory.fsCalls.length > 0) {
      lines.push("**Filesystem calls detected:**");
      for (const c of r.inventory.fsCalls) {
        lines.push(`- \`${c.file}:${c.line}\` — \`${c.api}(${c.target})\``);
      }
      lines.push("");
    }

    if (r.inventory.httpCalls.length > 0 || r.inventory.urls.length > 0) {
      lines.push("**Network calls & literal URLs detected:**");
      for (const c of r.inventory.httpCalls) {
        lines.push(`- \`${c.file}:${c.line}\` — \`${c.api}(${c.target})\``);
      }
      for (const u of r.inventory.urls) {
        lines.push(`- Literal URL: \`${u}\``);
      }
      lines.push("");
    } else if (r.runtime === "script") {
      lines.push("**Network calls:** None detected in AST.");
      lines.push("");
    }

    if (r.blockers.length > 0) {
      lines.push("**Blockers (must fix before merge):**");
      for (const b of r.blockers) lines.push(`- ❌ ${b}`);
      lines.push("");
    }

    if (r.warnings.length > 0) {
      lines.push("**Reviewer checklist / Warnings:**");
      for (const w of r.warnings) lines.push(`- ⚠️ ${w}`);
      lines.push("");
    }
  }
  return lines.join("\n");
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const allFolders = fs
    .readdirSync(WIDGETS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const targets = args.widgets.length > 0 ? args.widgets : allFolders;
  const results = targets.map(scanWidget);

  const md = renderMarkdown(results);
  const allLabels = [...new Set(results.flatMap((r) => r.labels))];
  const payload = { results, labels: allLabels };

  if (args.jsonOut) {
    fs.mkdirSync(path.dirname(args.jsonOut), { recursive: true });
    fs.writeFileSync(args.jsonOut, JSON.stringify(payload, null, 2), "utf8");
  }
  if (args.mdOut) {
    fs.mkdirSync(path.dirname(args.mdOut), { recursive: true });
    fs.writeFileSync(args.mdOut, md, "utf8");
  }

  let blockerCount = 0;
  for (const r of results) {
    blockerCount += r.blockers.length;
    const status = r.blockers.length ? "BLOCK" : "OK";
    console.log(`${status.padEnd(5)} ${r.id} (${r.tier}, risk=${r.riskLevel}, warnings=${r.warnings.length})`);
    for (const b of r.blockers) console.error(`  [BLOCKER] ${b}`);
    for (const w of r.warnings) console.warn(`  [WARN]    ${w}`);
  }

  if (blockerCount > 0) {
    console.error(`\nSecurity scan blocked ${blockerCount} issue(s).`);
    process.exit(1);
  }
}

main();
