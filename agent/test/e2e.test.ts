// Offline end-to-end check: the provided conformance script (conformance/run.ts, unmodified)
// drives the REAL HTTP server + engine + mock EHR. Only the model is replaced by a scripted one
// following the conformance conversation, so this needs no API key.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Engine } from "../conversation.js";
import { createAgentServer } from "../server.js";
import { createEhr, createPharmacyDirectory } from "../upstream.js";
import { freePort, lastWith, scriptedModel, startMock, tool, toolResults, type Mock } from "./testkit.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
let mock: Mock;
let server: Server;
let agentBase: string;

before(async () => {
  mock = await startMock();
  const model = scriptedModel([
    { text: "I can help. Please tell me your full name, date of birth, and phone last 4 digits or ZIP." },
    { tools: [tool("verify_identity", { first_name: "Alice", last_name: "Nguyen", date_of_birth: "1988-03-12", phone_last4: "1234", zip: "94107" })] },
    { tools: [tool("find_medication", { query: "Lisinopril" })] },
    (req) => ({ tools: [tool("prepare_request", { med_ids: toolResults(req).filter((r) => r.status === "match").map((r) => r.med_id), pharmacy_id: null })] }),
    { text: "" },
    (req) => ({ tools: [tool("confirm_request", { request_id: lastWith(req, "awaiting_confirmation").request_id })] }),
  ]);
  const engine = new Engine({
    ehr: createEhr(mock.base, "dev-ehr-key", 2000), pharmacy: createPharmacyDirectory(mock.base, "dev-pharmacy-key", 2000),
    callModel: model, log: () => {},
  });
  server = createAgentServer(engine, () => {});
  const port = await freePort();
  await new Promise<void>((r) => server.listen(port, r));
  agentBase = `http://localhost:${port}`;
});
after(() => { server.close(); mock.stop(); });

test("npm run conformance passes against the real server + engine (scripted model)", async () => {
  const { code, out } = await new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(join(ROOT, "node_modules/.bin/tsx"), [join(ROOT, "conformance/run.ts")], {
      env: { ...process.env, AGENT_BASE: agentBase, MOCK_BASE: mock.base },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });
  assert.equal(code, 0, out);
  assert.match(out, /CONFORMANCE PASSED/);
});
