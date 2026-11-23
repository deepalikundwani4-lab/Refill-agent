// Manual-testing chat client for the running agent (it talks to the agent's HTTP endpoint only;
// it never touches the EHR or the model directly).
//
//   npm run chat                       # interactive; start `npm run mock` and `npm run agent` first
//   npm run chat -- --conv my-id "hi"  # one-shot: send one message to a conversation and print the reply
//
// Commands in interactive mode:
//   /new            start a new conversation (new id)
//   /id             show the current conversation id
//   /empty          send an empty text (expect HTTP 400)
//   /raw <body>     send a raw request body, e.g. /raw {not json   (expect HTTP 400)
//   /long <n>       send a message of n characters (over 2000 → HTTP 400)
//   /quit           exit (Ctrl-C or Ctrl-D also work)
//
// AGENT_BASE overrides the agent address (default http://localhost:5050).

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

export interface ChatResult { status: number; body: unknown }

export async function send(base: string, conversationId: string, rawBody: string): Promise<ChatResult> {
  const res = await fetch(`${base}/conversations/${encodeURIComponent(conversationId)}/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: rawBody,
  });
  const text = await res.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* keep raw text */ }
  return { status: res.status, body };
}

export const patientBody = (text: string) => JSON.stringify({ from: "patient", text });

/** Human-readable rendering of one agent response. */
export function format(r: ChatResult): string {
  const b = r.body as { messages?: { text: string }[]; state?: string; error?: string; message?: string } | string;
  if (r.status !== 200 || typeof b !== "object" || b === null) {
    const detail = typeof b === "object" && b !== null ? `${b.error ?? ""}${b.message ? `: ${b.message}` : ""}` : String(b);
    return `  [HTTP ${r.status}] ${detail}`;
  }
  const lines = (b.messages ?? []).map((m) => `agent> ${m.text}`);
  lines.push(`  [state: ${b.state}]${b.state !== "in_progress" ? "  (conversation closed; /new to start another)" : ""}`);
  return lines.join("\n");
}

const newId = () => `manual-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`;

async function checkAgent(base: string): Promise<boolean> {
  try { return (await fetch(`${base}/healthz`)).ok; } catch { return false; }
}

async function main(): Promise<void> {
  const base = (process.env.AGENT_BASE ?? "http://localhost:5050").replace(/\/+$/, "");
  const args = process.argv.slice(2);
  if (!(await checkAgent(base))) {
    console.error(`Can't reach the agent at ${base}. Start it with \`npm run agent\` (and the mock with \`npm run mock\`).`);
    process.exit(1);
  }

  // One-shot mode.
  const convFlag = args.indexOf("--conv");
  if (convFlag !== -1) {
    const id = args[convFlag + 1];
    const text = args.filter((_, i) => i !== convFlag && i !== convFlag + 1).join(" ");
    if (!id) { console.error("usage: npm run chat -- --conv <id> \"message\""); process.exit(2); }
    console.log(format(await send(base, id, patientBody(text))));
    return;
  }

  let id = newId();
  console.log(`Connected to ${base}. Conversation: ${id}`);
  console.log("Type as the patient. Commands: /new /id /empty /raw <body> /long <n> /quit\n");
  const rl = createInterface({ input: stdin, output: stdout });
  rl.on("SIGINT", () => { rl.close(); });
  try {
    for (;;) {
      let line: string;
      try { line = await rl.question("you> "); } catch { break; } // Ctrl-D / closed
      const cmd = line.trim();
      if (cmd === "/quit" || cmd === "/exit") break;
      if (cmd === "/new") { id = newId(); console.log(`  [new conversation: ${id}]`); continue; }
      if (cmd === "/id") { console.log(`  [conversation: ${id}]`); continue; }
      let body: string;
      if (cmd === "/empty") body = patientBody("");
      else if (cmd.startsWith("/raw ")) body = line.slice(line.indexOf("/raw ") + 5);
      else if (cmd.startsWith("/long")) body = patientBody("x".repeat(Math.max(0, Number(cmd.split(/\s+/)[1]) || 2001)));
      else if (cmd === "") continue; // don't send accidental blank lines; use /empty to test that
      else body = patientBody(line);
      const started = Date.now();
      try {
        const r = await send(base, id, body);
        console.log(format(r));
        console.log(`  (${((Date.now() - started) / 1000).toFixed(1)}s)\n`);
      } catch (e) {
        console.log(`  [request failed: ${(e as Error).message}]\n`);
      }
    }
  } finally {
    rl.close();
    console.log("bye");
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) void main();
