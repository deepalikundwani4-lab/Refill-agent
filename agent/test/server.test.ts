// HTTP endpoint tests: request validation, error handling, and per-conversation serialization.
// Uses a stub engine, so these test only the HTTP layer.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { request as httpRequest } from "node:http";
import { createAgentServer, MAX_BODY_BYTES, MAX_TEXT_CHARS, type Handler } from "../server.js";
import { freePort } from "./testkit.js";

const seen: { id: string; text: string }[] = [];
const order: string[] = [];
const stub: Handler = {
  async handle(id, text) {
    seen.push({ id, text });
    if (text === "crash") throw new Error("boom");
    if (text.startsWith("slow")) { order.push(`start:${text}`); await new Promise((r) => setTimeout(r, 80)); order.push(`end:${text}`); }
    if (text.startsWith("fast")) { order.push(`start:${text}`); order.push(`end:${text}`); }
    return { messages: [{ from: "agent", text: `echo:${text}` }], state: "in_progress" };
  },
};

let server: Server;
let base: string;
before(async () => {
  server = createAgentServer(stub, () => {});
  const port = await freePort();
  await new Promise<void>((r) => server.listen(port, r));
  base = `http://localhost:${port}`;
});
after(() => server.close());

const post = (path: string, body: string | object, headers: Record<string, string> = { "content-type": "application/json" }) =>
  fetch(`${base}${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
const msg = (id: string, body: string | object) => post(`/conversations/${id}/messages`, body);

describe("routes", () => {
  test("GET /healthz → 200", async () => {
    const r = await fetch(`${base}/healthz`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true });
  });
  test("unknown path → 404 JSON", async () => {
    const r = await fetch(`${base}/nope`);
    assert.equal(r.status, 404);
    assert.equal((await r.json()).error, "not_found");
  });
  test("GET on the messages path → 405", async () => {
    const r = await fetch(`${base}/conversations/abc/messages`);
    assert.equal(r.status, 405);
  });
  test("valid message → 200 with the contract shape", async () => {
    const r = await msg("abc-1", { from: "patient", text: "hello" });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(body, { messages: [{ from: "agent", text: "echo:hello" }], state: "in_progress" });
  });
  test("`from` may be omitted", async () => {
    assert.equal((await msg("abc-2", { text: "hi" })).status, 200);
  });
});

describe("validation (rejected requests never reach the engine)", () => {
  const cases: [string, string | object, number, string][] = [
    ["malformed JSON", "{not json", 400, "invalid_json"],
    ["empty body", "", 400, "invalid_json"],
    ["JSON array", "[1,2]", 400, "invalid_body"],
    ["JSON string", '"hello"', 400, "invalid_body"],
    ["JSON null", "null", 400, "invalid_body"],
    ["missing text", { from: "patient" }, 400, "invalid_text"],
    ["text not a string", { from: "patient", text: 42 }, 400, "invalid_text"],
    ["empty text", { from: "patient", text: "" }, 400, "empty_text"],
    ["whitespace-only text", { from: "patient", text: "   \n\t " }, 400, "empty_text"],
    ["control-characters-only text", { from: "patient", text: "\u0000\u0007" }, 400, "empty_text"],
    ["text too long", { from: "patient", text: "a".repeat(MAX_TEXT_CHARS + 1) }, 400, "text_too_long"],
    ["wrong sender", { from: "agent", text: "hi" }, 400, "invalid_from"],
  ];
  for (const [name, body, status, error] of cases) {
    test(`${name} → ${status} ${error}`, async () => {
      const before = seen.length;
      const r = await msg("val-1", body);
      assert.equal(r.status, status);
      assert.equal((await r.json()).error, error);
      assert.equal(seen.length, before, "engine not called");
    });
  }
  test(`body over ${MAX_BODY_BYTES} bytes → 413 (declared length)`, async () => {
    const r = await msg("val-2", { text: "a".repeat(MAX_BODY_BYTES + 10) });
    assert.equal(r.status, 413);
    assert.equal((await r.json()).error, "body_too_large");
  });
  test("body over the limit with chunked encoding (no content-length) → 413", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(`${base}/conversations/val-3/messages`, { method: "POST", headers: { "content-type": "application/json", "transfer-encoding": "chunked" } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject);
      for (let i = 0; i < 20; i++) req.write("x".repeat(1024));
      req.end();
    });
    assert.equal(status, 413);
  });
  test("text at exactly the limit is accepted", async () => {
    assert.equal((await msg("val-4", { text: "a".repeat(MAX_TEXT_CHARS) })).status, 200);
  });
  test("text is trimmed and control characters stripped before the engine sees it", async () => {
    await msg("val-5", { text: "  hi\u0000 there\r\n " });
    assert.equal(seen.at(-1)!.text, "hi there");
  });
  test("bad conversation ids → 400", async () => {
    for (const id of ["a%20b", "x".repeat(129), "%E0%A4%A", "a%2Fb"]) {
      const r = await msg(id, { text: "hi" });
      assert.equal(r.status, 400, id);
    }
  });
});

describe("error handling and concurrency", () => {
  test("engine crash → 500 JSON, server keeps serving", async () => {
    const r = await msg("err-1", { text: "crash" });
    assert.equal(r.status, 500);
    assert.equal((await r.json()).error, "internal_error");
    assert.equal((await msg("err-1", { text: "after" })).status, 200);
  });
  test("messages for one conversation are processed one at a time, in order", async () => {
    order.length = 0;
    await Promise.all([msg("conc-1", { text: "slow-1" }), new Promise((r) => setTimeout(r, 10)).then(() => msg("conc-1", { text: "fast-2" }))]);
    assert.deepEqual(order, ["start:slow-1", "end:slow-1", "start:fast-2", "end:fast-2"]);
  });
  test("different conversations are not blocked by each other", async () => {
    order.length = 0;
    await Promise.all([msg("conc-a", { text: "slow-a" }), new Promise((r) => setTimeout(r, 10)).then(() => msg("conc-b", { text: "fast-b" }))]);
    assert.deepEqual(order.slice(0, 3), ["start:slow-a", "start:fast-b", "end:fast-b"]);
  });
});
