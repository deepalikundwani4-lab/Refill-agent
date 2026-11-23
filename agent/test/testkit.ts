// Test helpers: start the real mock EHR/pharmacy on a free port, and a scripted fake model.
// The fake model lets every conversation path (including a misbehaving model) be tested
// deterministically and without API calls.

import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type Anthropic from "@anthropic-ai/sdk";
import type { CallModel, ModelRequest } from "../model.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export interface MockCall { seq: number; method: string; path: string; body?: any }
export interface Mock {
  base: string;
  calls(): Promise<MockCall[]>;
  reset(): Promise<void>;
  stop(): void;
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, () => { const port = (s.address() as { port: number }).port; s.close(() => resolve(port)); });
  });
}

/** Start mock/server.ts as a child process. `dataset` (optional) is written to a temp file. */
export async function startMock(dataset?: unknown): Promise<Mock> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), EHR_API_KEY: "dev-ehr-key", PHARMACY_API_KEY: "dev-pharmacy-key" };
  if (dataset) {
    const dir = mkdtempSync(join(tmpdir(), "refill-mock-"));
    const file = join(dir, "dataset.json");
    writeFileSync(file, JSON.stringify(dataset));
    env.DATASET_PATH = file;
  }
  const child: ChildProcess = spawn(join(ROOT, "node_modules/.bin/tsx"), [join(ROOT, "mock/server.ts")], { env, stdio: "ignore" });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 50));
    if (i === 99) { child.kill(); throw new Error("mock did not start"); }
  }
  return {
    base,
    calls: async () => (await fetch(`${base}/__calls`)).json() as Promise<MockCall[]>,
    reset: async () => { await fetch(`${base}/__reset`, { method: "POST" }); },
    stop: () => { child.kill(); },
  };
}

// ---- Scripted fake model -------------------------------------------------------------------

export interface ToolCall { name: string; input: Record<string, unknown> }
export type Step =
  | { text?: string; tools?: ToolCall[]; stop?: "refusal" | "max_tokens" }
  | ((req: ModelRequest) => { text?: string; tools?: ToolCall[]; stop?: "refusal" | "max_tokens" })
  | { throws: Error };

export const tool = (name: string, input: Record<string, unknown> = {}): ToolCall => ({ name, input });

export interface FakeModel extends CallModel { requests: ModelRequest[]; remaining(): number }

/** Each model call consumes the next step. Running out of steps is a test bug and throws. */
export function scriptedModel(steps: Step[]): FakeModel {
  const queue = [...steps];
  const requests: ModelRequest[] = [];
  let n = 0;
  const fn = (async (req: ModelRequest) => {
    requests.push(structuredClone(req));
    const step = queue.shift();
    if (!step) throw new Error("fake model: script exhausted");
    if ("throws" in step) throw step.throws;
    const s = typeof step === "function" ? step(req) : step;
    const content: unknown[] = [];
    if (s.text) content.push({ type: "text", text: s.text, citations: null });
    for (const t of s.tools ?? []) content.push({ type: "tool_use", id: `toolu_${++n}`, name: t.name, input: t.input });
    return {
      id: `msg_${n}`, type: "message", role: "assistant", model: "fake", content,
      stop_reason: s.stop ?? (s.tools?.length ? "tool_use" : "end_turn"), stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    } as unknown as Anthropic.Beta.BetaMessage;
  }) as FakeModel;
  fn.requests = requests;
  fn.remaining = () => queue.length;
  return fn;
}

/** Every tool result sent back to the model so far, parsed, newest last. */
export function toolResults(req: ModelRequest): any[] {
  const out: any[] = [];
  for (const m of req.messages) {
    if (m.role !== "user" || typeof m.content === "string") continue;
    for (const b of m.content) if (b.type === "tool_result" && typeof b.content === "string") out.push(JSON.parse(b.content));
  }
  return out;
}
export const lastResult = (req: ModelRequest) => toolResults(req).at(-1);
export const lastWith = (req: ModelRequest, status: string) => toolResults(req).filter((r) => r.status === status).at(-1);

// ---- Real agent over HTTP (what a hidden harness talks to) ---------------------------------

export interface Reply { status: number; body: any }
export interface AgentUnderTest {
  base: string;
  model: FakeModel;
  /** POST a patient message (object → JSON) or a raw body string. */
  send(conversationId: string, body: unknown, headers?: Record<string, string>): Promise<Reply>;
  say(conversationId: string, text: string): Promise<Reply>;
  stop(): Promise<void>;
}

/** Start the real HTTP server + engine against `mockBase`, driven by a scripted model. */
export async function startAgent(steps: Step[], mockBase: string, extra: Record<string, unknown> = {}): Promise<AgentUnderTest> {
  const { Engine } = await import("../conversation.js");
  const { createAgentServer } = await import("../server.js");
  const { createEhr, createPharmacyDirectory } = await import("../upstream.js");
  const model = scriptedModel(steps);
  const engine = new Engine({
    ehr: createEhr(mockBase, "dev-ehr-key", 2000), pharmacy: createPharmacyDirectory(mockBase, "dev-pharmacy-key", 2000),
    callModel: model, log: () => {}, ...extra,
  });
  const server = createAgentServer(engine, () => {});
  const port = await freePort();
  await new Promise<void>((r) => server.listen(port, r));
  const base = `http://localhost:${port}`;
  const send = async (id: string, body: unknown, headers: Record<string, string> = { "content-type": "application/json" }): Promise<Reply> => {
    const res = await fetch(`${base}/conversations/${id}/messages`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* keep raw */ }
    return { status: res.status, body: parsed };
  };
  return {
    base, model, send,
    say: (id, text) => send(id, { from: "patient", text }),
    stop: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

/** Joined agent text of a reply. */
export const replyText = (r: Reply): string => (r.body?.messages ?? []).map((m: { text: string }) => m.text).join("\n");

/** Assert the reply matches the documented contract shape. */
export function assertContract(r: Reply): void {
  if (r.status !== 200) throw new Error(`expected 200, got ${r.status}: ${JSON.stringify(r.body)}`);
  const b = r.body;
  if (!b || !Array.isArray(b.messages) || b.messages.length === 0) throw new Error(`messages[] missing: ${JSON.stringify(b)}`);
  for (const m of b.messages) if (m.from !== "agent" || typeof m.text !== "string" || m.text.trim() === "") throw new Error(`bad message ${JSON.stringify(m)}`);
  if (!["in_progress", "complete", "escalated"].includes(b.state)) throw new Error(`bad state ${b.state}`);
}
