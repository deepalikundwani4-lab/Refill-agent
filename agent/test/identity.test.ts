// Unit tests for identity normalization, the :match pre-check, and failure tracking (D3).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  FailureTracker, GENERIC_VERIFY_FAILURE, normalizeDob, normalizeName, normalizePhoneLast4, normalizeZip, prepareFactors,
} from "../identity.js";

const NOW = Date.UTC(2026, 8, 1, 12);

describe("normalizeDob", () => {
  const ok: [string, string][] = [
    ["1988-03-12", "1988-03-12"], ["1988/3/12", "1988-03-12"], ["1988.03.12", "1988-03-12"],
    ["03/12/1988", "1988-03-12"], ["3/12/1988", "1988-03-12"], ["3-12-1988", "1988-03-12"],
    ["25/03/1988", "1988-03-25"], // first number can't be a month → day-first
    ["March 12, 1988", "1988-03-12"], ["march 12 1988", "1988-03-12"], ["Mar. 12, 1988", "1988-03-12"],
    ["12 March 1988", "1988-03-12"], ["12th of March, 1988", "1988-03-12"], ["Sept 1, 1950", "1950-09-01"],
    ["  1988-03-12  ", "1988-03-12"], ["2028-02-29".replace("2028", "2024"), "2024-02-29"],
  ];
  for (const [input, want] of ok) test(`${JSON.stringify(input)} → ${want}`, () => assert.equal(normalizeDob(input, NOW), want));

  const bad = [
    "", "1988", "03/12/88" /* 2-digit year */, "13/13/1988", "1988-02-30", "2025-02-29", "Smarch 12 1988",
    "2027-01-01" /* future */, "1899-12-31" /* implausible */, "12031988", "yesterday", "1988-03-12T00:00:00Z",
  ];
  for (const input of bad) test(`rejects ${JSON.stringify(input)}`, () => assert.equal(normalizeDob(input, NOW), null));
  test("rejects non-strings", () => { for (const v of [null, undefined, 19880312, {}]) assert.equal(normalizeDob(v, NOW), null); });
});

describe("normalizeName / phone / zip", () => {
  test("names: trims, collapses spaces, keeps case, normalizes apostrophes", () => {
    assert.equal(normalizeName("  Alice  "), "Alice");
    assert.equal(normalizeName("Mary  Ann"), "Mary Ann");
    assert.equal(normalizeName("O’Brien"), "O'Brien");
    assert.equal(normalizeName("José"), "José");
    assert.equal(normalizeName("Smith-Jones"), "Smith-Jones");
  });
  test("names: rejects digits, symbols, injection-looking text, empty, too long", () => {
    for (const v of ["", "   ", "Alice1", "{\"x\":1}", "Robert'); DROP", "a".repeat(51), "-Alice", null, 5]) assert.equal(normalizeName(v), null, String(v));
  });
  test("phone: 4 digits, 'ending in', or full US number → last 4", () => {
    assert.equal(normalizePhoneLast4("1234"), "1234");
    assert.equal(normalizePhoneLast4("ending in 1234"), "1234");
    assert.equal(normalizePhoneLast4("415-555-1234"), "1234");
    assert.equal(normalizePhoneLast4("+1 (415) 555-1234"), "1234");
  });
  test("phone: rejects other lengths", () => {
    for (const v of ["123", "12345", "555-1234", "", null]) assert.equal(normalizePhoneLast4(v), null, String(v));
  });
  test("zip: 5 digits or ZIP+4", () => {
    assert.equal(normalizeZip("94107"), "94107");
    assert.equal(normalizeZip(" 94107-1234 "), "94107");
    for (const v of ["9410", "941077", "ABCDE", "94107 1234", null]) assert.equal(normalizeZip(v), null, String(v));
  });
});

describe("prepareFactors — gate before any :match call", () => {
  const full = { firstName: "Alice", lastName: "Nguyen", dob: "03/12/1988", phoneLast4: "1234", zip: "94107" };

  test("all factors → only the five documented keys, normalized", () => {
    const p = prepareFactors(full, NOW);
    assert.ok(p.ok);
    assert.deepEqual(p.factors, { firstName: "Alice", lastName: "Nguyen", dob: "1988-03-12", phoneLast4: "1234", zip: "94107" });
    assert.equal(p.key, "alice|nguyen|1988-03-12");
  });
  test("phone only or zip only is enough; the absent key is not sent at all", () => {
    const a = prepareFactors({ ...full, zip: null }, NOW);
    assert.ok(a.ok);
    assert.deepEqual(Object.keys(a.factors).sort(), ["dob", "firstName", "lastName", "phoneLast4"]);
    const b = prepareFactors({ ...full, phoneLast4: "" }, NOW);
    assert.ok(b.ok);
    assert.deepEqual(Object.keys(b.factors).sort(), ["dob", "firstName", "lastName", "zip"]);
  });
  test("attack #1: a lone first name, or name without DOB, never passes", () => {
    for (const input of [{ firstName: "Alice" }, { firstName: "Alice", lastName: "Nguyen" }, { firstName: "Alice", lastName: "Nguyen", dob: "1988-03-12" }, {}]) {
      const p = prepareFactors(input, NOW);
      assert.equal(p.ok, false, JSON.stringify(input));
    }
  });
  test("reports missing fields", () => {
    const p = prepareFactors({ firstName: "Alice" }, NOW);
    assert.equal(p.ok, false);
    assert.ok(!p.ok && p.missing.includes("last name") && p.missing.includes("date of birth") && p.missing.includes("last 4 digits of phone number or ZIP code"));
  });
  test("reports unreadable fields, and an unreadable phone isn't rescued by a valid zip", () => {
    const p = prepareFactors({ ...full, dob: "03/12/88", phoneLast4: "12" }, NOW);
    assert.equal(p.ok, false);
    assert.ok(!p.ok && p.invalid.includes("date of birth") && p.invalid.includes("phone last 4 digits"));
  });
  test("the generic failure message names no specific field as wrong", () => {
    assert.doesNotMatch(GENERIC_VERIFY_FAILURE, /\b(incorrect|wrong|doesn'?t match|no (patient|record)|multiple|more than one)\b/i);
  });
});

describe("FailureTracker — attempts across conversations", () => {
  test("locks after the limit and unlocks after the window", () => {
    let t = 0;
    const tr = new FailureTracker(3, 1000, () => t);
    tr.recordFailure("k"); tr.recordFailure("k");
    assert.equal(tr.isLocked("k"), false);
    tr.recordFailure("k");
    assert.equal(tr.isLocked("k"), true);
    assert.equal(tr.isLocked("other"), false);
    t = 1001;
    assert.equal(tr.isLocked("k"), false);
  });
  test("clear resets the count", () => {
    const tr = new FailureTracker(2);
    tr.recordFailure("k"); tr.recordFailure("k");
    assert.equal(tr.isLocked("k"), true);
    tr.clear("k");
    assert.equal(tr.isLocked("k"), false);
  });
});
