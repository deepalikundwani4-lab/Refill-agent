// Unit tests for medication matching (D8): exact or clarified, never fuzzy.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { matchMedication } from "../medmatch.js";

const meds = [
  { medId: "a", name: "Lisinopril 10mg" },
  { medId: "b", name: "Hydralazine 25 mg" },
  { medId: "c", name: "Metformin 500mg" },
  { medId: "d", name: "Metformin 1000mg" },
  { medId: "e", name: "Vitamin D3 50000 IU" },
];

describe("matchMedication", () => {
  test("exact drug name, any case, inside a sentence", () => {
    for (const q of ["Lisinopril", "lisinopril", "I'd like to refill my Lisinopril please.", "LISINOPRIL 10 MG"]) {
      const m = matchMedication(q, meds);
      assert.equal(m.kind, "match", q);
      assert.equal(m.kind === "match" && m.med.medId, "a");
    }
  });
  test("strength written with or without a space", () => {
    const m = matchMedication("hydralazine 25mg", meds);
    assert.equal(m.kind === "match" && m.med.medId, "b");
  });
  test("look-alike name never matches (hydroxyzine ≠ hydralazine)", () => {
    const m = matchMedication("hydroxyzine", meds);
    assert.equal(m.kind, "none");
    assert.equal(m.kind === "none" && m.available.length, meds.length);
  });
  test("misspelling doesn't match (no fuzzy guessing)", () => assert.equal(matchMedication("lisinoprl", meds).kind, "none"));
  test("partial word doesn't match", () => assert.equal(matchMedication("lisin", meds).kind, "none"));
  test("colloquial name ('my blood pressure pill') → not found, agent must ask", () => assert.equal(matchMedication("my blood pressure pill", meds).kind, "none"));
  test("two strengths of the same drug → ambiguous", () => {
    const m = matchMedication("metformin", meds);
    assert.equal(m.kind, "ambiguous");
    assert.deepEqual(m.kind === "ambiguous" && m.candidates.map((c) => c.medId), ["c", "d"]);
  });
  test("strength disambiguates", () => {
    assert.equal((matchMedication("metformin 500", meds) as any).med.medId, "c");
    assert.equal((matchMedication("the 1000mg metformin", meds) as any).med.medId, "d");
  });
  test("strength not on record → strength_mismatch, not a silent pick", () => {
    const m = matchMedication("lisinopril 20mg", meds);
    assert.equal(m.kind, "strength_mismatch");
    assert.equal(m.kind === "strength_mismatch" && m.requested, "20");
  });
  test("multi-word names with digits in the name (Vitamin D3)", () => {
    assert.equal((matchMedication("vitamin d3", meds) as any).med?.medId, "e");
  });
  test("empty or punctuation-only query → none", () => {
    for (const q of ["", "   ", "???"]) assert.equal(matchMedication(q, meds).kind, "none");
  });
  test("only this patient's list is searched", () => assert.equal(matchMedication("warfarin", meds).kind, "none"));
});
