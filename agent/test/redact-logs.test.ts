// Tests for the transcript redactor (tools/redact-logs.ts), on made-up data.

import { test } from "node:test";
import assert from "node:assert/strict";
import { makeRedactor } from "../../tools/redact-logs.js";

const r = makeRedactor({ username: "jdoe", names: ["Jane Doe"], ids: ["11111111-2222-3333-4444-555555555555"] });

test("redacts emails (except the allowlist), ids, username in paths and names; keeps JSON valid", () => {
  const line = JSON.stringify({
    cwd: "/Users/jdoe/Documents/Project/x", slug: "-Users-jdoe-Documents", accountUuid: "11111111-2222-3333-4444-555555555555",
    text: "Author: Jane Doe <jane.doe@example.com>. Ask Jane or Ms Doe. Co-Authored-By: Claude <noreply@anthropic.com>",
  });
  const out = r.redact(line);
  const parsed = JSON.parse(out);
  assert.equal(parsed.cwd, "/Users/user/Documents/Project/x");
  assert.equal(parsed.slug, "-Users-user-Documents");
  assert.equal(parsed.accountUuid, "<redacted-id>");
  assert.equal(parsed.text, "Author: <name> <<email>>. Ask <name> or Ms <name>. Co-Authored-By: Claude <noreply@anthropic.com>");
  assert.deepEqual(r.leftovers(out), { emails: 0, ids: 0, username: 0, names: 0, apiKeys: 0 });
});

const FAKE_KEY = ["sk", "ant", "FAKEFAKEFAKE"].join("-"); // built at run time so no key-shaped literal is in the source

test("leftovers reports what would leak", () => {
  assert.deepEqual(r.leftovers(`jdoe Jane x@y.io ${FAKE_KEY} 11111111-2222-3333-4444-555555555555`), { emails: 1, ids: 1, username: 1, names: 1, apiKeys: 1 });
});

test("key-shaped strings are redacted", () => {
  assert.equal(r.redact(`key=${FAKE_KEY} end`), "key=<api-key> end");
});

test("names are matched as whole words only", () => {
  assert.equal(r.redact("Janet and Doering stay"), "Janet and Doering stay");
});
