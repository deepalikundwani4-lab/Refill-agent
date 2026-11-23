// Copy this project's Claude Code session transcripts into docs/ai-log/ with personal data redacted
// (docs/ai-log/README.md). The originals in ~/.claude/projects/ are only read, never modified.
//
//   REDACT_NAMES="First Last" npm run ai-log
//
// Redacts, in the copies:
//   - anything shaped like an Anthropic API key (sk-ant-...)
//   - every email address, except an allowlist (noreply@anthropic.com from commit trailers)
//   - the account and organization UUIDs from Claude Code's session metadata, wherever they appear
//   - the macOS username (taken from the OS, so it isn't written in this file), in paths and elsewhere
//   - each name in REDACT_NAMES (comma-separated), plus each of its words on its own
// Then it re-scans the copies and fails if anything is left, and checks that every line is valid JSON.
// No personal values are hardcoded here, and none are printed.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = join(ROOT, "docs", "ai-log");
const EMAIL_ALLOW = new Set(["noreply@anthropic.com"]);
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const API_KEY = /sk-ant-[A-Za-z0-9_-]{8,}/g;
const ACCOUNT_FIELDS = /"(accountUuid|organizationUuid)"\s*:\s*"([^"]+)"/g;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface Redactor { redact(text: string): string; leftovers(text: string): Record<string, number> }

export function makeRedactor(opts: { username: string; names: string[]; ids: string[] }): Redactor {
  const words = [...new Set(opts.names.flatMap((n) => [n, ...n.split(/\s+/)]).map((w) => w.trim()).filter((w) => w.length >= 3))]
    .sort((a, b) => b.length - a.length); // full names before single words
  const rules: [RegExp, string][] = [
    [API_KEY, "<api-key>"], // anything shaped like an Anthropic key, real or a test fake
    [EMAIL, "<email>"],
    ...opts.ids.map((id) => [new RegExp(escapeRe(id), "g"), "<redacted-id>"] as [RegExp, string]),
    // Username first, everywhere (it can be part of a longer word, like the project folder name).
    [new RegExp(escapeRe(opts.username), "gi"), "user"],
    ...words.map((w) => [new RegExp(`\\b${escapeRe(w)}\\b`, "gi"), "<name>"] as [RegExp, string]),
  ];
  return {
    redact(text) {
      let out = text;
      for (const [re, rep] of rules) {
        out = rep === "<email>" ? out.replace(re, (m) => (EMAIL_ALLOW.has(m.toLowerCase()) ? m : rep)) : out.replace(re, rep);
      }
      return out;
    },
    leftovers(text) {
      const count = (re: RegExp) => (text.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")) ?? []).length;
      return {
        emails: (text.match(EMAIL) ?? []).filter((m) => !EMAIL_ALLOW.has(m.toLowerCase())).length,
        ids: opts.ids.reduce((n, id) => n + count(new RegExp(escapeRe(id), "g")), 0),
        username: count(new RegExp(escapeRe(opts.username), "gi")),
        names: words.reduce((n, w) => n + count(new RegExp(`\\b${escapeRe(w)}\\b`, "gi")), 0),
        apiKeys: (text.match(API_KEY) ?? []).length,
      };
    },
  };
}

function main(): void {
  const username = userInfo().username;
  const names = (process.env.REDACT_NAMES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (names.length === 0) { console.error("Set REDACT_NAMES (comma-separated names to redact)."); process.exit(2); }
  const slug = ROOT.replace(/\/+$/, "").replace(/[/.]/g, "-");
  const src = join(homedir(), ".claude", "projects", slug);
  const files = readdirSync(src).filter((f) => f.endsWith(".jsonl")).sort();
  if (files.length === 0) { console.error(`No .jsonl transcripts in ${src.replace(homedir(), "~")}`); process.exit(1); }

  // Collect the account/org ids from metadata so they can be replaced wherever they appear.
  const ids = new Set<string>();
  const raw = new Map<string, string>();
  for (const f of files) {
    const text = readFileSync(join(src, f), "utf8");
    raw.set(f, text);
    for (const m of text.matchAll(ACCOUNT_FIELDS)) ids.add(m[2]);
  }
  const r = makeRedactor({ username, names, ids: [...ids] });

  mkdirSync(OUT, { recursive: true });
  let failed = false;
  for (const f of files) {
    const text = raw.get(f)!;
    const out = r.redact(text);
    const lines = out.split("\n").filter(Boolean);
    const bad = lines.filter((l) => { try { JSON.parse(l); return false; } catch { return true; } }).length;
    const left = r.leftovers(out);
    const leftTotal = Object.values(left).reduce((a, b) => a + b, 0);
    writeFileSync(join(OUT, f), out);
    console.log(`${f}: ${text.split("\n").filter(Boolean).length} → ${lines.length} lines, invalid JSON lines: ${bad}, remaining after redaction: ${JSON.stringify(left)}`);
    if (bad || leftTotal) failed = true;
  }
  console.log(failed ? "FAILED: something was left or a line no longer parses." : `OK: ${files.length} transcript(s) written to docs/ai-log/.`);
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
