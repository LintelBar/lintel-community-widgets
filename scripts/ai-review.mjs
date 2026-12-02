#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const WIDGETS_DIR = path.join(ROOT, "widgets");

function parseArgs(argv) {
  const args = { widgets: [], mdOut: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--widget" && argv[i + 1]) args.widgets.push(argv[++i]);
    else if (argv[i] === "--markdown" && argv[i + 1]) args.mdOut = argv[++i];
  }
  return args;
}

function collectWidgetBundle(widgetId) {
  const dir = path.join(WIDGETS_DIR, widgetId);
  const parts = [];
  const walk = (cur) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      const rel = path.relative(dir, full).replace(/\\/g, "/");
      if (entry.isDirectory()) walk(full);
      else if (/\.(json|js|mjs)$/i.test(entry.name)) {
        const text = fs.readFileSync(full, "utf8").slice(0, 24000);
        parts.push(`--- FILE: widgets/${widgetId}/${rel} ---\n${text}`);
      }
    }
  };
  walk(dir);
  return parts.join("\n\n");
}

const SYSTEM_PROMPT = `You are a strict security auditor reviewing community widget submissions for Lintel (a Windows top-bar app).
Analyze the submitted widget manifest, listing metadata, and JavaScript code (if any).
Provide a concise Markdown review with these exact headings:
- **Intent vs. Behavior**: Does the implementation match the stated summary/description?
- **Data Flow & Network**: What local data/secrets enter the widget, and where does it go?
- **Privilege Check**: Are all requested permissions, hosts, paths, or trust:"full" strictly necessary?
- **Suspicious Patterns / Recommendations**: Any command injection, shell escaping risks, exfiltration, phishing, or bugs.
- **Suggested Verdict**: \`APPROVE-READY\`, \`NEEDS-CHANGES\`, or \`HIGH-RISK-REVIEW\`.
Be factual, cite filenames/lines, and never invent vulnerabilities not in the code.`;

async function callGemini(prompt, apiKey) {
  const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 1500 },
      }),
    }
  );
  if (!res.ok) throw new Error(`Gemini API ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "";
}

async function callAnthropic(prompt, apiKey) {
  const model = process.env.ANTHROPIC_MODEL || "claude-sonnet-4-20250514";
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 1500,
      temperature: 0.1,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.content?.map((c) => c.text).join("") || "";
}

async function callOpenAI(prompt, apiKey) {
  const model = process.env.OPENAI_MODEL || "gpt-4.1-mini";
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      max_tokens: 1500,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ],
    }),
  });
  if (!res.ok) throw new Error(`OpenAI API ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content || "";
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const writeOut = (text) => {
    if (args.mdOut) {
      fs.mkdirSync(path.dirname(args.mdOut), { recursive: true });
      fs.writeFileSync(args.mdOut, text, "utf8");
    } else {
      console.log(text);
    }
  };

  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const anthropicKey = process.env.ANTHROPIC_API_KEY?.trim();
  const openaiKey = process.env.OPENAI_API_KEY?.trim();

  if (!geminiKey && !anthropicKey && !openaiKey) {
    writeOut(
      "### AI Security Triage\n\n_Skipped — add `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY` to repository secrets to enable automated AI triage on PRs._\n"
    );
    return;
  }

  const targets =
    args.widgets.length > 0
      ? args.widgets
      : fs
          .readdirSync(WIDGETS_DIR, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort();

  if (targets.length === 0) {
    writeOut("### AI Security Triage\n\n_No widget folders changed in this PR._\n");
    return;
  }

  const bundle = targets.map(collectWidgetBundle).join("\n\n").slice(0, 80000);
  const prompt = `Review these Lintel community widget submission files:\n\n${bundle}`;

  let provider = "Gemini";
  let review = "";
  try {
    if (geminiKey) {
      provider = "Gemini";
      review = await callGemini(prompt, geminiKey);
    } else if (anthropicKey) {
      provider = "Anthropic";
      review = await callAnthropic(prompt, anthropicKey);
    } else {
      provider = "OpenAI";
      review = await callOpenAI(prompt, openaiKey);
    }
  } catch (err) {
    writeOut(`### AI Security Triage (${provider})\n\n⚠️ Automated AI triage failed (non-blocking): \`${err.message}\`\n`);
    return;
  }

  writeOut(
    `### AI Security Triage (${provider} — advisory only, human review still required)\n\n${review.trim()}\n`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(0); // Advisory step should never break PR validation unexpectedly
});
