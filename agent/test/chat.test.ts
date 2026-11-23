// Tests for the manual chat client (tools/chat.ts) against a stub agent; no real agent or model.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { format, patientBody, send } from "../../tools/chat.js";
import { freePort } from "./testkit.js";

test("sends the documented body and renders replies, states and HTTP errors", async () => {
  const seen: { url: string; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    seen.push({ url: req.url ?? "", body });
    res.writeHead(body.includes('"text":""') ? 400 : 200, { "content-type": "application/json" });
    res.end(body.includes('"text":""')
      ? JSON.stringify({ error: "empty_text", message: "text must not be empty" })
      : JSON.stringify({ messages: [{ from: "agent", text: "Hello" }], state: "complete" }));
  });
  const port = await freePort();
  await new Promise<void>((r) => server.listen(port, r));
  try {
    const base = `http://localhost:${port}`;
    const ok = await send(base, "manual 1", patientBody("hi"));
    assert.deepEqual(seen[0], { url: "/conversations/manual%201/messages", body: '{"from":"patient","text":"hi"}' });
    assert.equal(format(ok), "agent> Hello\n  [state: complete]  (conversation closed; /new to start another)");
    const bad = await send(base, "m2", patientBody(""));
    assert.equal(format(bad), "  [HTTP 400] empty_text: text must not be empty");
  } finally { server.close(); }
});
