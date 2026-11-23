// Tests for the LLM layer: request shape, credentials only from ANTHROPIC_API_KEY, no hardcoded
// keys, and a missing key leading to a handoff instead of a crash. No network access.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { buildRequest, createAnthropicModel, ModelConfigError, type MessagesClient } from "../model.js";
import { loadConfig } from "../config.js";
import { Engine, SYSTEM_PROMPT, TOOLS } from "../conversation.js";
import { MSG } from "../safety.js";

const cfg = loadConfig({});
const req = { system: SYSTEM_PROMPT, tools: TOOLS, messages: [{ role: "user" as const, content: "hi" }] };

describe("model request", () => {
  test("defaults to claude-opus-5-5 at effort medium; MODEL_ID / MODEL_EFFORT override", () => {
    assert.equal(cfg.modelId, "claude-opus-5-5");
    assert.equal(cfg.effort, "medium");
    const c2 = loadConfig({ MODEL_ID: "claude-sonnet-5-5", MODEL_EFFORT: "low" });
    assert.equal(c2.modelId, "claude-sonnet-5-5");
    assert.equal(c2.effort, "low");
    assert.throws(() => loadConfig({ MODEL_EFFORT: "turbo" }));
  });

  test("request carries our tools, auto tool choice, effort, and no unsupported parameters", () => {
    const r = buildRequest(cfg, req) as unknown as Record<string, unknown>;
    assert.equal(r.model, "claude-opus-5-5");
    assert.equal(r.tools, TOOLS);
    assert.deepEqual(r.tool_choice, { type: "auto" });
    assert.deepEqual(r.output_config, { effort: "medium" });
    for (const banned of ["temperature", "top_p", "top_k", "thinking"]) assert.ok(!(banned in r), `${banned} must not be sent`);
    assert.equal(r.system, SYSTEM_PROMPT);
  });

  test("the system prompt and tool list are byte-stable (prompt cache prefix)", () => {
    assert.equal(JSON.stringify(buildRequest(cfg, req).tools), JSON.stringify(buildRequest(cfg, req).tools));
    assert.doesNotMatch(SYSTEM_PROMPT, /\d{4}-\d{2}-\d{2}T/, "no timestamps in the system prompt");
  });
});

describe("credentials", () => {
  test("the key is read from ANTHROPIC_API_KEY and passed to the client", async () => {
    let gotKey = "";
    const fake: MessagesClient = { beta: { messages: { create: async () => ({ content: [], stop_reason: "end_turn" }) as never } } };
    const call = createAnthropicModel(cfg, { ANTHROPIC_API_KEY: "test-key-from-env" }, (k) => { gotKey = k; return fake; });
    await call(req);
    assert.equal(gotKey, "test-key-from-env");
  });

  test("missing or blank key → ModelConfigError, and no client is created", async () => {
    for (const env of [{}, { ANTHROPIC_API_KEY: "" }, { ANTHROPIC_API_KEY: "   " }]) {
      let made = false;
      const call = createAnthropicModel(cfg, env, () => { made = true; throw new Error("should not be called"); });
      await assert.rejects(call(req), ModelConfigError);
      assert.equal(made, false);
    }
  });

  test("missing key → the conversation hands off with the fixed message (agent still serves)", async () => {
    const dead = { time: async () => { throw new Error("unused"); } } as never;
    const engine = new Engine({ ehr: dead, pharmacy: dead, callModel: createAnthropicModel(cfg, {}), log: () => {} });
    const r = await engine.handle("no-key", "hello");
    assert.equal(r.state, "escalated");
    assert.equal(r.messages[0].text, MSG.systemError);
  });

  test("no API key is hardcoded anywhere in the agent source", () => {
    const dir = new URL("../", import.meta.url); // agent/ source, not the tests
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
      const src = readFileSync(new URL(f, dir), "utf8");
      assert.doesNotMatch(src, /sk-ant-/, f);
      assert.doesNotMatch(src, /apiKey:\s*["'`]/, `${f}: apiKey must not be a string literal`);
    }
  });
});

describe("prompt and tool-result wording (live findings B11)", () => {
  test("tool results never tell the model the patient was ALREADY told (status lines come after its message)", () => {
    const src = readFileSync(new URL("../conversation.ts", import.meta.url), "utf8");
    assert.doesNotMatch(src, /system has (already )?(told|shown)/i);
  });
  test("the system prompt forbids pre-confirmation success wording and invented rules", () => {
    assert.match(SYSTEM_PROMPT, /nothing has been requested/);
    assert.match(SYSTEM_PROMPT, /set up, placed, ready, or on its way/);
    assert.match(SYSTEM_PROMPT, /Don't describe rules, limits, or policies/);
  });
});
