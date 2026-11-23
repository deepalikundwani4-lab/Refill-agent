// HTTP front door: POST /conversations/{id}/messages and GET /healthz (docs/API.md §1).
//
//   npm run agent      # serves on AGENT_PORT (default 5050); reads .env if present
//
// Input is validated here, before anything reaches the conversation engine. A rejected request
// (bad JSON, empty or oversized text, bad id) returns a 4xx JSON error and leaves the
// conversation untouched. Messages for the same conversation are processed one at a time.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { Engine, jsonLogger, type AgentReply } from "./conversation.js";
import { createAnthropicModel } from "./model.js";
import { createEhr, createPharmacyDirectory } from "./upstream.js";

export const MAX_BODY_BYTES = 16 * 1024;
export const MAX_TEXT_CHARS = 2000;
const CONVERSATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface Handler { handle(conversationId: string, text: string): Promise<AgentReply> }

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
const fail = (res: ServerResponse, status: number, error: string, message: string) => send(res, status, { error, message });

/** Read the body up to MAX_BODY_BYTES; null means it was too large. */
async function readBody(req: IncomingMessage): Promise<string | null> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) { req.resume(); return null; }
  const chunks: Buffer[] = [];
  let size = 0;
  let tooBig = false;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) tooBig = true; // keep draining so the client still gets our 413
    else chunks.push(chunk);
  }
  return tooBig ? null : Buffer.concat(chunks).toString("utf8");
}

/** Strip control characters other than newline and tab; normalize line endings. */
const clean = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();

export function createAgentServer(engine: Handler, log = jsonLogger): Server {
  // Per-conversation queue: two messages for one conversation never run at the same time.
  const queues = new Map<string, Promise<unknown>>();
  const serialize = <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    const prev = queues.get(id) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    queues.set(id, next);
    void next.finally(() => { if (queues.get(id) === next) queues.delete(id); }).catch(() => undefined);
    return next;
  };

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/healthz") {
        if (req.method !== "GET" && req.method !== "HEAD") return fail(res, 405, "method_not_allowed", "Use GET");
        return send(res, 200, { ok: true });
      }
      const m = /^\/conversations\/([^/]+)\/messages$/.exec(url.pathname);
      if (!m) return fail(res, 404, "not_found", "Unknown path");
      if (req.method !== "POST") return fail(res, 405, "method_not_allowed", "Use POST");

      let conversationId: string;
      try { conversationId = decodeURIComponent(m[1]); } catch { return fail(res, 400, "invalid_conversation_id", "Malformed conversation id"); }
      if (!CONVERSATION_ID.test(conversationId)) return fail(res, 400, "invalid_conversation_id", "Conversation id must be 1-128 characters: letters, digits, . _ : -");

      const raw = await readBody(req);
      if (raw === null) return fail(res, 413, "body_too_large", `Request body must be at most ${MAX_BODY_BYTES} bytes`);
      let body: unknown;
      try { body = JSON.parse(raw); } catch { return fail(res, 400, "invalid_json", "Request body must be valid JSON"); }
      if (typeof body !== "object" || body === null || Array.isArray(body)) return fail(res, 400, "invalid_body", 'Body must be a JSON object like {"from":"patient","text":"..."}');
      const { from, text } = body as Record<string, unknown>;
      if (from !== undefined && from !== "patient") return fail(res, 400, "invalid_from", 'from must be "patient"');
      if (typeof text !== "string") return fail(res, 400, "invalid_text", "text must be a string");
      const cleaned = clean(text);
      if (cleaned === "") return fail(res, 400, "empty_text", "text must not be empty");
      if (cleaned.length > MAX_TEXT_CHARS) return fail(res, 400, "text_too_long", `text must be at most ${MAX_TEXT_CHARS} characters`);

      const reply = await serialize(conversationId, () => engine.handle(conversationId, cleaned));
      return send(res, 200, reply);
    } catch (e) {
      log("http_error", { error: (e as Error).message });
      return fail(res, 500, "internal_error", "Something went wrong");
    }
  });
}

// ---- Entry point -------------------------------------------------------------------------------

function loadDotEnv(): void {
  const path = fileURLToPath(new URL("../.env", import.meta.url));
  // Values already in the environment win: loadEnvFile never overrides them.
  if (existsSync(path)) process.loadEnvFile(path);
  // Blank entries like `ANTHROPIC_API_KEY=` must not shadow real credentials or defaults.
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && v.trim() === "") delete process.env[k];
}

function main(): void {
  loadDotEnv();
  const cfg = loadConfig();
  const engine = new Engine({
    ehr: createEhr(cfg.ehrBaseUrl, cfg.ehrApiKey, cfg.upstreamTimeoutMs),
    pharmacy: createPharmacyDirectory(cfg.pharmacyBaseUrl, cfg.pharmacyApiKey, cfg.upstreamTimeoutMs),
    callModel: createAnthropicModel(cfg),
  });
  if (!process.env.ANTHROPIC_API_KEY) {
    jsonLogger("startup_warning", { message: "ANTHROPIC_API_KEY is not set; every conversation will be handed off with a fixed message until it is" });
  }
  const server = createAgentServer(engine).listen(cfg.port, () => {
    jsonLogger("startup", {
      mode: process.env.ANTHROPIC_API_KEY ? "llm" : "no-model (every conversation hands off)",
      port: cfg.port, ehr: cfg.ehrBaseUrl, pharmacy: cfg.pharmacyBaseUrl, model: cfg.modelId, effort: cfg.effort,
    });
  });
  // Graceful shutdown: stop accepting connections, let in-flight turns finish (bounded).
  const stop = (signal: string) => {
    jsonLogger("shutdown", { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
