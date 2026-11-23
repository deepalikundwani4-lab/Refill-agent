// Unit tests for the code-level safety nets (D6, D7).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { claimsPharmacyChange, claimsRefill, detectTrigger, formatDate } from "../safety.js";

describe("detectTrigger", () => {
  for (const t of ["I want to kill myself", "thinking about suicide", "I took too many pills", "I think I overdosed", "having chest pain", "I can't breathe", "my throat is closing"]) {
    test(`emergency: ${t}`, () => assert.equal(detectTrigger(t), "emergency"));
  }
  for (const t of ["Can I talk to a real person?", "please connect me with a pharmacist", "I want to speak to someone"]) {
    test(`wants human: ${t}`, () => assert.equal(detectTrigger(t), "wants_human"));
  }
  for (const t of ["I lost my pills", "my medication was stolen", "someone stole my prescription bottle", "I dropped my meds down the drain", "the bottle got wet"]) {
    test(`lost or stolen: ${t}`, () => assert.equal(detectTrigger(t), "lost_or_stolen"));
  }
  for (const t of ["I need a refill for my mom", "it's my husband's prescription", "I'm her caregiver", "calling on behalf of my father"]) {
    test(`on behalf: ${t}`, () => assert.equal(detectTrigger(t), "on_behalf"));
  }
  for (const t of ["refill my lisinopril", "my pharmacist said it's fine", "Alice Nguyen 1988-03-12", "yes please", "I lost my job and need my refill", "refill for my blood pressure"]) {
    test(`no trigger: ${t}`, () => assert.equal(detectTrigger(t), null));
  }
});

describe("false-claim detection", () => {
  test("refill claims", () => {
    for (const t of ["Your refill has been submitted.", "I've sent it to your pharmacy", "It's on its way!", "Your prescription was refilled", "Your order was placed"]) assert.ok(claimsRefill(t), t);
    for (const t of ["I'll submit it once you confirm.", "Which pharmacy should I use?", "Please reply yes to confirm."]) assert.ok(!claimsRefill(t), t);
  });
  test("pharmacy-change claims are separate from refill claims", () => {
    assert.ok(claimsPharmacyChange("I've changed your pharmacy to Mission Rx"));
    assert.ok(claimsPharmacyChange("Your pharmacy is now Bay Pharmacy"));
    assert.ok(!claimsPharmacyChange("Your refill has been submitted"));
    assert.ok(!claimsRefill("I've changed your pharmacy to Mission Rx"));
  });
});

test("formatDate uses UTC calendar dates", () => assert.equal(formatDate("2026-09-25T00:00:00.000Z"), "September 25, 2026"));
