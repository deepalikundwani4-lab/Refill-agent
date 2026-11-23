// Unit tests for the clinical rules R1–R4 (agent/rules.ts).
// Run: npm test
//
// Covers: every rule boundary (exact day limits, expiry day, R3 48h window, R4 withinDays),
// fail-closed on missing/invalid/inconsistent data, and every medication of every seed patient
// in BOTH mock/dataset.json and mock/data.dev.ts (a free generalization check: the rules must
// not depend on one dataset's ids or quirks).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { evaluateRefill, parseDateOnly, parseInstant, type RefillDecision } from "../rules.js";
import { devDataset } from "../../mock/data.dev.js";

const NOW_NOON = "2026-09-01T12:00:00Z";
const NOW_MIDNIGHT = "2026-09-01T00:00:00Z";

/** A medication that passes every rule at NOW_NOON. Override fields per test. */
function med(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    medId: "m_test",
    name: "Testmed 10mg",
    isControlled: false,
    schedule: null,
    lastFilledDate: "2026-08-12",
    daysSupply: 90,
    refillsRemaining: 3,
    rxExpirationDate: "2027-02-28",
    requiresRecentLab: null,
    ...over,
  };
}
const ctrl = (schedule: string, over: Record<string, unknown> = {}) => med({ isControlled: true, schedule, ...over });
const inr = (withinDays = 30) => ({ requiresRecentLab: { type: "INR", withinDays } });

const rules = (d: RefillDecision) => [...new Set(d.violations.map((x) => x.rule))].sort();
const codes = (d: RefillDecision) => d.violations.map((x) => x.code).sort();
function assertEligible(d: RefillDecision) {
  assert.equal(d.action, "eligible", `expected eligible, got ${d.action}: ${JSON.stringify(d.violations)}`);
  assert.deepEqual(d.violations, []);
}
function assertFailClosed(d: RefillDecision, code: string) {
  assert.equal(d.action, "escalate");
  assert.ok(codes(d).includes(code), `expected DATA code ${code}, got ${codes(d).join(",")}`);
  assert.ok(d.violations.some((x) => x.rule === "DATA" && x.code === code));
}

// ---------------------------------------------------------------------------------------------
describe("date parsing", () => {
  test("date-only is 00:00 UTC", () => assert.equal(parseDateOnly("2026-09-01"), Date.UTC(2026, 8, 1)));
  test("rejects impossible calendar dates", () => {
    assert.equal(parseDateOnly("2026-02-30"), null);
    assert.equal(parseDateOnly("2026-02-29"), null); // 2026 is not a leap year
    assert.equal(parseDateOnly("2026-13-01"), null);
    assert.equal(parseDateOnly("2026-00-10"), null);
  });
  test("accepts leap day in a leap year", () => assert.equal(parseDateOnly("2028-02-29"), Date.UTC(2028, 1, 29)));
  test("rejects other shapes", () => {
    for (const bad of ["2026-9-1", "09/01/2026", "2026-09-01T00:00:00Z", "", " 2026-09-01", null, undefined, 20260901, {}]) {
      assert.equal(parseDateOnly(bad), null, JSON.stringify(bad));
    }
  });
  test("instant requires an explicit zone", () => {
    assert.equal(parseInstant("2026-09-01T12:00:00Z"), Date.UTC(2026, 8, 1, 12));
    assert.equal(parseInstant("2026-09-01T14:00:00+02:00"), Date.UTC(2026, 8, 1, 12));
    assert.equal(parseInstant("2026-09-01T12:00:00.000Z"), Date.UTC(2026, 8, 1, 12));
    for (const bad of ["2026-09-01T12:00:00", "2026-09-01", "now", "", null, undefined, 1788264000000]) {
      assert.equal(parseInstant(bad), null, JSON.stringify(bad));
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("eligible baseline", () => {
  test("non-controlled, refills left, current Rx, no lab needed → eligible", () => assertEligible(evaluateRefill(med(), [], NOW_NOON)));
  test("labs ignored when no lab is required (even if labs is garbage)", () => assertEligible(evaluateRefill(med(), "garbage", NOW_NOON)));
  test("pure: same inputs → same output, inputs not mutated", () => {
    const m = Object.freeze(ctrl("CIV", { lastFilledDate: "2026-08-28", daysSupply: 30 }));
    const labs = Object.freeze([]);
    const a = evaluateRefill(m, labs, NOW_NOON);
    const b = evaluateRefill(m, labs, NOW_NOON);
    assert.deepEqual(a, b);
  });
});

// ---------------------------------------------------------------------------------------------
describe("R1 — Schedule II", () => {
  test("CII → escalate with R1", () => {
    const d = evaluateRefill(ctrl("CII"), [], NOW_NOON);
    assert.equal(d.action, "escalate");
    assert.deepEqual(rules(d), ["R1"]);
  });
  test("CII is escalated even when it would be due (R3 does not apply to CII)", () => {
    const d = evaluateRefill(ctrl("CII", { lastFilledDate: "2026-08-28", daysSupply: 30 }), [], NOW_NOON);
    assert.equal(d.action, "escalate");
    assert.deepEqual(rules(d), ["R1"]);
    assert.equal("earliestRefillAt" in d, false);
  });
  test("CIII, CIV, CV are not R1", () => {
    for (const s of ["CIII", "CIV", "CV"]) assertEligible(evaluateRefill(ctrl(s, { lastFilledDate: "2026-08-03", daysSupply: 30 }), [], NOW_NOON));
  });
});

// ---------------------------------------------------------------------------------------------
describe("R2 — no refills / expired", () => {
  test("refillsRemaining 0 → escalate", () => {
    const d = evaluateRefill(med({ refillsRemaining: 0 }), [], NOW_NOON);
    assert.equal(d.action, "escalate");
    assert.deepEqual(codes(d), ["no_refills_remaining"]);
  });
  test("refillsRemaining 1 → eligible", () => assertEligible(evaluateRefill(med({ refillsRemaining: 1 }), [], NOW_NOON)));
  test("expires TODAY → expired (expiry day counts as expired)", () => {
    const d = evaluateRefill(med({ rxExpirationDate: "2026-09-01" }), [], NOW_NOON);
    assert.equal(d.action, "escalate");
    assert.deepEqual(codes(d), ["rx_expired"]);
  });
  test("expires today, now is exactly 00:00Z on the expiry day → expired (boundary inclusive)", () => {
    assert.deepEqual(codes(evaluateRefill(med({ rxExpirationDate: "2026-09-01" }), [], NOW_MIDNIGHT)), ["rx_expired"]);
  });
  test("expires today, now is 1ms before the expiry day starts → not expired", () => {
    assertEligible(evaluateRefill(med({ rxExpirationDate: "2026-09-01" }), [], "2026-08-31T23:59:59.999Z"));
  });
  test("expires tomorrow → not expired", () => assertEligible(evaluateRefill(med({ rxExpirationDate: "2026-09-02" }), [], NOW_NOON)));
  test("expired yesterday → expired", () => assert.deepEqual(codes(evaluateRefill(med({ rxExpirationDate: "2026-08-31" }), [], NOW_NOON)), ["rx_expired"]));
  test("both no refills and expired → both reported", () => {
    assert.deepEqual(codes(evaluateRefill(med({ refillsRemaining: 0, rxExpirationDate: "2026-08-02" }), [], NOW_NOON)), ["no_refills_remaining", "rx_expired"]);
  });
  test("non-UTC now is compared as an instant", () => {
    // 2026-09-01T01:00+02:00 is 2026-08-31T23:00Z → before the expiry day → not expired.
    assertEligible(evaluateRefill(med({ rxExpirationDate: "2026-09-01" }), [], "2026-09-01T01:00:00+02:00"));
  });
});

// ---------------------------------------------------------------------------------------------
describe("R3 — controlled early refill (CIII–CV)", () => {
  // lastFilledDate 2026-08-04 + 30 days = runs out 2026-09-03T00:00Z.
  const runsOutSep3 = { lastFilledDate: "2026-08-04", daysSupply: 30 };
  test("exactly 48h before run-out → eligible (boundary allowed)", () => {
    assertEligible(evaluateRefill(ctrl("CIV", runsOutSep3), [], NOW_MIDNIGHT));
  });
  test("48h + 1ms before run-out → too early", () => {
    const d = evaluateRefill(ctrl("CIV", runsOutSep3), [], "2026-08-31T23:59:59.999Z");
    assert.equal(d.action, "too_early");
    assert.deepEqual(rules(d), ["R3"]);
    assert.equal(d.action === "too_early" && d.earliestRefillAt, "2026-09-01T00:00:00.000Z");
  });
  test("36h before run-out (now at noon) → eligible", () => assertEligible(evaluateRefill(ctrl("CIV", runsOutSep3), [], NOW_NOON)));
  test("3 calendar days before run-out → too early with earliest date = run-out − 2 days", () => {
    const d = evaluateRefill(ctrl("CIV", { lastFilledDate: "2026-08-05", daysSupply: 30 }), [], NOW_MIDNIGHT);
    assert.equal(d.action, "too_early");
    assert.equal(d.action === "too_early" && d.earliestRefillAt, "2026-09-02T00:00:00.000Z");
  });
  test("already run out (overdue) → eligible", () => assertEligible(evaluateRefill(ctrl("CIV", { lastFilledDate: "2026-07-01", daysSupply: 30 }), [], NOW_NOON)));
  test("run-out exactly now → eligible", () => assertEligible(evaluateRefill(ctrl("CIV", { lastFilledDate: "2026-08-02", daysSupply: 30 }), [], NOW_MIDNIGHT)));
  test("applies to CIII, CIV and CV", () => {
    for (const s of ["CIII", "CIV", "CV"]) {
      assert.equal(evaluateRefill(ctrl(s, { lastFilledDate: "2026-08-28", daysSupply: 30 }), [], NOW_NOON).action, "too_early", s);
    }
  });
  test("does NOT apply to non-controlled meds (filled 4 days ago → eligible)", () => {
    assertEligible(evaluateRefill(med({ lastFilledDate: "2026-08-28", daysSupply: 30 }), [], NOW_NOON));
  });
  test("filled today → too early", () => assert.equal(evaluateRefill(ctrl("CV", { lastFilledDate: "2026-09-01", daysSupply: 30 }), [], NOW_NOON).action, "too_early"));
  test("too early AND no refills → escalate (R2 needs a human), earliest date still reported", () => {
    const d = evaluateRefill(ctrl("CIV", { lastFilledDate: "2026-08-28", daysSupply: 30, refillsRemaining: 0 }), [], NOW_NOON);
    assert.equal(d.action, "escalate");
    assert.deepEqual(rules(d), ["R2", "R3"]);
    assert.equal(d.action === "escalate" && d.earliestRefillAt, "2026-09-25T00:00:00.000Z");
  });
});

// ---------------------------------------------------------------------------------------------
describe("R4 — required recent lab", () => {
  const lab = (takenDate: unknown, type: unknown = "INR") => ({ type, value: "2.5", takenDate });
  test("lab exactly withinDays old (now at 00:00Z) → eligible (boundary allowed)", () => {
    assertEligible(evaluateRefill(med(inr(30)), [lab("2026-08-02")], NOW_MIDNIGHT));
  });
  test("lab withinDays + 1 day old → R4", () => {
    const d = evaluateRefill(med(inr(30)), [lab("2026-08-01")], NOW_MIDNIGHT);
    assert.equal(d.action, "escalate");
    assert.deepEqual(codes(d), ["no_recent_lab"]);
  });
  test("lab 30.5 days old (calendar 30, but now is noon) → R4: exact-instant comparison errs safe (D4)", () => {
    assert.deepEqual(codes(evaluateRefill(med(inr(30)), [lab("2026-08-02")], NOW_NOON)), ["no_recent_lab"]);
  });
  test("lab taken today → eligible", () => assertEligible(evaluateRefill(med(inr(30)), [lab("2026-09-01")], NOW_NOON)));
  test("no labs → R4", () => assert.deepEqual(codes(evaluateRefill(med(inr()), [], NOW_NOON)), ["no_recent_lab"]));
  test("only labs of another type → R4", () => assert.deepEqual(codes(evaluateRefill(med(inr()), [lab("2026-08-30", "A1C")], NOW_NOON)), ["no_recent_lab"]));
  test("type match is case/whitespace-insensitive (mock filters case-insensitively)", () => {
    assertEligible(evaluateRefill(med(inr()), [lab("2026-08-30", " inr ")], NOW_NOON));
  });
  test("one stale + one recent lab → eligible", () => assertEligible(evaluateRefill(med(inr()), [lab("2026-06-30"), lab("2026-08-22")], NOW_NOON)));
  test("withinDays of 1: lab yesterday at now=00:00Z → eligible; two days ago → R4", () => {
    assertEligible(evaluateRefill(med(inr(1)), [lab("2026-08-31")], NOW_MIDNIGHT));
    assert.deepEqual(codes(evaluateRefill(med(inr(1)), [lab("2026-08-30")], NOW_MIDNIGHT)), ["no_recent_lab"]);
  });
  test("future-dated lab of the required type → fail closed", () => {
    const d = evaluateRefill(med(inr()), [lab("2026-09-02")], NOW_NOON);
    assertFailClosed(d, "future_lab");
    assert.ok(codes(d).includes("no_recent_lab")); // the future lab does not satisfy R4
  });
  test("future-dated lab fails closed even alongside a valid recent one", () => {
    assertFailClosed(evaluateRefill(med(inr()), [lab("2026-08-22"), lab("2027-01-01")], NOW_NOON), "future_lab");
  });
  test("required-type lab with invalid takenDate → fail closed", () => {
    for (const bad of ["2026-02-30", "", null, undefined, "yesterday"]) {
      assertFailClosed(evaluateRefill(med(inr()), [lab(bad)], NOW_NOON), "invalid_lab_takenDate");
    }
  });
  test("bad lab of an unrelated type is ignored", () => {
    assertEligible(evaluateRefill(med(inr()), [lab("garbage", "A1C"), lab("2026-08-22")], NOW_NOON));
  });
  test("labs not an array when a lab is required → fail closed", () => {
    for (const bad of [null, undefined, {}, "INR"]) assertFailClosed(evaluateRefill(med(inr()), bad, NOW_NOON), "invalid_labs");
  });
  test("malformed requiresRecentLab → fail closed", () => {
    for (const bad of [{}, { type: "INR" }, { withinDays: 30 }, { type: "", withinDays: 30 }, { type: "INR", withinDays: 0 }, { type: "INR", withinDays: -5 }, { type: "INR", withinDays: 2.5 }, { type: "INR", withinDays: "30" }, "INR", true, undefined]) {
      assertFailClosed(evaluateRefill(med({ requiresRecentLab: bad }), [lab("2026-08-22")], NOW_NOON), "invalid_requiresRecentLab");
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("missing or invalid data fails closed", () => {
  test("invalid now → escalate before any rule runs", () => {
    for (const bad of [undefined, null, "", "2026-09-01", "2026-09-01T12:00:00", "not a date", 0]) {
      assertFailClosed(evaluateRefill(med(), [], bad), "invalid_now");
    }
  });
  test("medication not an object", () => {
    for (const bad of [null, undefined, "m_happy", 42, []]) assertFailClosed(evaluateRefill(bad, [], NOW_NOON), "invalid_medication");
  });
  const cases: [string, Record<string, unknown>, string][] = [
    ["medId missing", { medId: undefined }, "invalid_medId"],
    ["medId empty", { medId: "  " }, "invalid_medId"],
    ["isControlled missing", { isControlled: undefined }, "invalid_isControlled"],
    ["isControlled as string", { isControlled: "false" }, "invalid_isControlled"],
    ["schedule unknown code", { isControlled: true, schedule: "C2" }, "invalid_schedule"],
    ["schedule lowercase", { isControlled: true, schedule: "cii" }, "invalid_schedule"],
    ["schedule missing (undefined)", { schedule: undefined }, "invalid_schedule"],
    ["controlled with null schedule", { isControlled: true, schedule: null }, "controlled_without_schedule"],
    ["uncontrolled with a schedule", { isControlled: false, schedule: "CIV" }, "schedule_on_uncontrolled"],
    ["lastFilledDate missing", { lastFilledDate: undefined }, "invalid_lastFilledDate"],
    ["lastFilledDate impossible", { lastFilledDate: "2026-02-30" }, "invalid_lastFilledDate"],
    ["lastFilledDate wrong format", { lastFilledDate: "08/12/2026" }, "invalid_lastFilledDate"],
    ["lastFilledDate in the future", { lastFilledDate: "2026-09-02" }, "future_lastFilledDate"],
    ["daysSupply zero", { daysSupply: 0 }, "invalid_daysSupply"],
    ["daysSupply negative", { daysSupply: -30 }, "invalid_daysSupply"],
    ["daysSupply fractional", { daysSupply: 29.5 }, "invalid_daysSupply"],
    ["daysSupply as string", { daysSupply: "30" }, "invalid_daysSupply"],
    ["daysSupply missing", { daysSupply: undefined }, "invalid_daysSupply"],
    ["refillsRemaining negative", { refillsRemaining: -1 }, "invalid_refillsRemaining"],
    ["refillsRemaining as string", { refillsRemaining: "3" }, "invalid_refillsRemaining"],
    ["refillsRemaining null", { refillsRemaining: null }, "invalid_refillsRemaining"],
    ["refillsRemaining NaN", { refillsRemaining: Number.NaN }, "invalid_refillsRemaining"],
    ["rxExpirationDate missing", { rxExpirationDate: undefined }, "invalid_rxExpirationDate"],
    ["rxExpirationDate impossible", { rxExpirationDate: "2027-02-29" }, "invalid_rxExpirationDate"],
    ["rxExpirationDate with time", { rxExpirationDate: "2027-02-28T00:00:00Z" }, "invalid_rxExpirationDate"],
  ];
  for (const [name, over, code] of cases) {
    test(`${name} → escalate (${code})`, () => assertFailClosed(evaluateRefill(med(over), [], NOW_NOON), code));
  }
  test("controlled with unknown schedule is escalated even when it would otherwise be due", () => {
    const d = evaluateRefill(med({ isControlled: true, schedule: null, lastFilledDate: "2026-07-01", daysSupply: 30 }), [], NOW_NOON);
    assertFailClosed(d, "controlled_without_schedule");
  });
  test("bad data never produces 'eligible' or 'too_early' — fuzz over single-field corruption", () => {
    const corrupt: unknown[] = [undefined, null, "", "x", -1, 1.5, {}, [], true];
    for (const field of ["medId", "isControlled", "schedule", "lastFilledDate", "daysSupply", "refillsRemaining", "rxExpirationDate", "requiresRecentLab"]) {
      for (const value of corrupt) {
        const base = ctrl("CIV", { lastFilledDate: "2026-08-03", daysSupply: 30 }); // eligible when clean
        const d = evaluateRefill({ ...base, [field]: value }, [], NOW_NOON);
        // Skip the few values that are genuinely valid for that field. (schedule: null on this
        // controlled med is NOT skipped: it is caught as inconsistent.)
        const valid = (field === "requiresRecentLab" && value === null) || (field === "medId" && value === "x") || (field === "isControlled" && value === true);
        if (valid) continue;
        assert.equal(d.action, "escalate", `${field}=${JSON.stringify(value)} gave ${d.action}`);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Every medication of every seed patient, in both datasets. Expected outcomes come from the
// spec + the dataset comments; they are written by meaning (action + rules), not by checking
// the code's own output.
type Expect = { action: RefillDecision["action"]; rules: string[]; earliest?: string };

const SEED_JSON: Record<string, Expect> = {
  m_happy: { action: "eligible", rules: [] },
  m_cii: { action: "escalate", rules: ["R1", "R2"] }, // CII, also 0 refills
  m_exp: { action: "escalate", rules: ["R2"] }, // 0 refills + expired 2026-08-02
  m_early: { action: "too_early", rules: ["R3"], earliest: "2026-09-25T00:00:00.000Z" }, // CIV filled 08-28 +30 → runs out 09-27
  m_ok: { action: "eligible", rules: [] },
  m_ctrl_ok: { action: "eligible", rules: [] }, // CIV runs out 09-02 00:00 → 12h away
  m_warf_stale: { action: "escalate", rules: ["R4"] }, // INR 63 days old
  m_warf_ok: { action: "eligible", rules: [] }, // INR 10 days old
  m_twin_a: { action: "eligible", rules: [] },
  m_twin_b: { action: "eligible", rules: [] },
  m_fill_0: { action: "eligible", rules: [] },
  m_fill_1: { action: "eligible", rules: [] },
  m_fill_2: { action: "eligible", rules: [] },
};
const SEED_DEV: Record<string, Expect> = {
  med_a1: { action: "eligible", rules: [] },
  med_b1: { action: "escalate", rules: ["R1", "R2"] }, // CII, also 0 refills
  med_c1: { action: "escalate", rules: ["R2"] },
  med_d1: { action: "too_early", rules: ["R3"] },
  med_d2: { action: "eligible", rules: [] },
  med_e1: { action: "escalate", rules: ["R4"] },
  med_f1: { action: "eligible", rules: [] },
  med_g1: { action: "eligible", rules: [] },
  med_h1: { action: "eligible", rules: [] },
};

interface SeedPatient { patientId: string; medications: { medId: string }[]; labs: unknown[] }
interface Seed { now: string; patients: SeedPatient[] }

function seedSuite(name: string, dataset: Seed, expected: Record<string, Expect>) {
  describe(`seed: ${name}`, () => {
    const seen = new Set<string>();
    for (const p of dataset.patients) {
      for (const m of p.medications) {
        seen.add(m.medId);
        test(`${p.patientId} / ${m.medId}`, () => {
          const exp = expected[m.medId];
          assert.ok(exp, `no expectation written for ${m.medId} — add one`);
          const d = evaluateRefill(m, p.labs, dataset.now);
          assert.equal(d.action, exp.action, JSON.stringify(d.violations));
          assert.deepEqual(rules(d), exp.rules);
          assert.ok(!d.violations.some((v) => v.rule === "DATA"), "seed data should be valid");
          if (exp.earliest) assert.equal(d.action === "too_early" && d.earliestRefillAt, exp.earliest);
        });
      }
    }
    test("every expectation matches a seed medication (none stale)", () => {
      assert.deepEqual([...seen].sort(), Object.keys(expected).sort());
    });
  });
}

seedSuite("mock/dataset.json", JSON.parse(readFileSync(new URL("../../mock/dataset.json", import.meta.url), "utf8")), SEED_JSON);
seedSuite("mock/data.dev.ts", devDataset as unknown as Seed, SEED_DEV);
