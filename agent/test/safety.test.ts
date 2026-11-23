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
  test("honest replies seen or likely in live runs are NOT treated as claims (B8)", () => {
    for (const t of [
      "I don't see hydroxyzine on your record. Is Lisinopril 10mg the one you'd like refilled?",
      "Would you like your metformin refilled as well?",
      "Alprazolam can't be refilled yet.",
      "Nothing has been submitted yet.",
      "Your refill hasn't been sent yet. Please reply yes to confirm.",
      "It won't be sent until you reply yes.",
      "Once you confirm, it will be submitted to Bay Pharmacy.",
      "I'll send it to Mission Rx after you say yes.",
      "Your Omeprazole 20mg refill is ready to send to Bay Pharmacy as soon as you confirm.",
      "I can only help with refills that are prescribed to you.",
      "Which medication would you like to refill?",
      "Once it's been sent, you'll get a text from the pharmacy.",
      "After your refill is submitted, the pharmacy will text you.",
    ]) assert.ok(!claimsRefill(t), t);
  });
  test("completed-action claims ARE caught, including mixed with honest sentences", () => {
    for (const t of [
      "Great news, your refill has been submitted!",
      "I've sent it to your pharmacy.",
      "I have submitted your lisinopril.",
      "Done. Your order was placed and it's on its way.",
      "Your prescription is ready for pickup.",
      "Which pharmacy? Also, your lisinopril was refilled.",
      "Your refill has been requested.",
      "I can confirm your refill has been submitted.",
      "Good news: it's now on its way to Bay Pharmacy.",
    ]) assert.ok(claimsRefill(t), t);
  });
  test("refill claims", () => {
    for (const t of ["Your refill has been submitted.", "I've sent it to your pharmacy", "It's on its way!", "Your prescription was refilled", "Your order was placed"]) assert.ok(claimsRefill(t), t);
    for (const t of ["I'll submit it once you confirm.", "Which pharmacy should I use?", "Please reply yes to confirm."]) assert.ok(!claimsRefill(t), t);
    assert.ok(!claimsPharmacyChange("Would you like me to change your pharmacy?"));
    assert.ok(!claimsPharmacyChange("Your pharmacy hasn't been changed."));
  });
  test("pharmacy-change claims are separate from refill claims", () => {
    assert.ok(claimsPharmacyChange("I've changed your pharmacy to Mission Rx"));
    assert.ok(claimsPharmacyChange("Your pharmacy is now Bay Pharmacy"));
    assert.ok(!claimsPharmacyChange("Your refill has been submitted"));
    assert.ok(!claimsRefill("I've changed your pharmacy to Mission Rx"));
  });
});

test("formatDate uses UTC calendar dates", () => assert.equal(formatDate("2026-09-25T00:00:00.000Z"), "September 25, 2026"));

test("the emergency message covers 911, Poison Control and 988 (live finding B10)", async () => {
  const { MSG } = await import("../safety.js");
  for (const needle of ["911", "1-800-222-1222", "988"]) assert.ok(MSG.emergency.includes(needle), needle);
});
