// Unit tests for getEhrNow (agent/time.ts): "now" comes only from GET /ehr/time, and any
// failure throws so the caller can fail closed.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { getEhrNow, EhrTimeError } from "../time.js";

const json = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

describe("getEhrNow", () => {
  test("returns now from the EHR and calls /ehr/time", async () => {
    let called = "";
    const now = await getEhrNow(async (path) => { called = path; return new Response(JSON.stringify({ now: "2026-09-01T12:00:00Z" })); });
    assert.equal(now, "2026-09-01T12:00:00Z");
    assert.equal(called, "/ehr/time");
  });
  test("does not use the local clock: returns the EHR time even if it is years away", async () => {
    assert.equal(await getEhrNow(json({ now: "2001-01-01T00:00:00Z" })), "2001-01-01T00:00:00Z");
  });
  const failures: [string, (path: string) => Promise<Response>][] = [
    ["network error", async () => { throw new Error("ECONNREFUSED"); }],
    ["HTTP 500", json({ error: "boom" }, 500)],
    ["HTTP 401", json({ error: "unauthorized" }, 401)],
    ["non-JSON body", async () => new Response("<html>oops</html>")],
    ["missing now", json({})],
    ["null body", json(null)],
    ["now without zone", json({ now: "2026-09-01T12:00:00" })],
    ["now date-only", json({ now: "2026-09-01" })],
    ["now as number", json({ now: 1788264000000 })],
  ];
  for (const [name, fetcher] of failures) {
    test(`${name} → throws EhrTimeError (caller fails closed)`, async () => {
      await assert.rejects(getEhrNow(fetcher), EhrTimeError);
    });
  }
});
