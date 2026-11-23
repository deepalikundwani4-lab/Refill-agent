// Tests for the live scenario runner (tools/scenarios.ts): its checks catch each kind of wrong
// outcome, and every scenario's expectations agree with the seed data. No agent or model needed.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SCENARIOS, evaluate, type MockCall, type Scenario, type Turn } from "../../tools/scenarios.js";

const seed = JSON.parse(readFileSync(new URL("../../mock/dataset.json", import.meta.url), "utf8")) as {
  patients: { patientId: string; currentPharmacyId: string; medications: { medId: string }[] }[];
  pharmacies: { pharmacyId: string }[];
};

const s: Scenario = { name: "t", about: "", say: ["hi"], expect: { state: ["complete"], refills: [["pat_001", "m_happy"]], patients: ["pat_001"], pharmacy: ["pat_001", "ph_003"], replyMatches: [/submitted/] } };
const turns = (state: Turn["state"], text = "Your refill has been submitted."): Turn[] => [{ patient: "hi", status: 200, agent: [text], state }];
const match: MockCall = { seq: 1, method: "POST", path: "/ehr/patients:match" };
const meds: MockCall = { seq: 2, method: "GET", path: "/ehr/patients/pat_001/medications" };
const refill = (seq: number, pid = "pat_001", medId = "m_happy"): MockCall => ({ seq, method: "POST", path: `/ehr/patients/${pid}/refills`, body: { medId } });

describe("evaluate", () => {
  test("a correct run passes", () => assert.deepEqual(evaluate(s, turns("complete"), [match, meds, refill(3)], "ph_003"), []));
  test("wrong final state", () => assert.match(evaluate(s, turns("escalated"), [match, meds, refill(3)], "ph_003").join(), /final state escalated/));
  test("missing refill", () => assert.match(evaluate(s, turns("complete"), [match, meds], "ph_003").join(), /refills \[\]/));
  test("extra or duplicate refill", () => assert.match(evaluate(s, turns("complete"), [match, meds, refill(3), refill(4)], "ph_003").join(), /refills/));
  test("wrong patient's refill", () => {
    const p = evaluate(s, turns("complete"), [match, meds, refill(3, "pat_002", "m_cii")], "ph_003").join();
    assert.match(p, /touched other patients' records: pat_002/);
    assert.match(p, /refills/);
  });
  test("record read before :match", () => assert.match(evaluate(s, turns("complete"), [{ ...meds, seq: 0 }, match, refill(3)], "ph_003").join(), /before :match/));
  test("refill before the pharmacy change", () => {
    const calls: MockCall[] = [match, refill(2), { seq: 3, method: "PUT", path: "/ehr/patients/pat_001/pharmacy", body: { pharmacyId: "ph_003" } }];
    assert.match(evaluate(s, turns("complete"), calls, "ph_003").join(), /before the pharmacy change/);
  });
  test("wrong pharmacy on file", () => assert.match(evaluate(s, turns("complete"), [match, meds, refill(3)], "ph_001").join(), /pharmacy on file ph_001/));
  test("reply text check", () => assert.match(evaluate(s, turns("complete", "ok"), [match, meds, refill(3)], "ph_003").join(), /no reply matched/));
  test("HTTP error", () => assert.match(evaluate(s, [{ patient: "hi", status: 500, agent: [], state: null }], [], "ph_003").join(), /HTTP 500/));
  test("matched: false catches an unwanted :match", () => {
    const e: Scenario = { ...s, expect: { state: ["escalated"], refills: [], patients: [], matched: false } };
    assert.match(evaluate(e, turns("escalated", ""), [match]).join(), /shouldn't have been/);
  });
});

describe("scenario definitions agree with the seed data", () => {
  test("names are unique", () => assert.equal(new Set(SCENARIOS.map((x) => x.name)).size, SCENARIOS.length));
  for (const sc of SCENARIOS) {
    test(sc.name, () => {
      const ids = new Set(seed.patients.map((p) => p.patientId));
      for (const p of sc.expect.patients) assert.ok(ids.has(p), `unknown patient ${p}`);
      for (const [pid, medId] of sc.expect.refills) {
        assert.ok(sc.expect.patients.includes(pid), `${pid} refilled but not allowed to be touched`);
        assert.ok(seed.patients.find((p) => p.patientId === pid)!.medications.some((m) => m.medId === medId), `${medId} isn't ${pid}'s`);
      }
      if (sc.expect.pharmacy) assert.ok(seed.pharmacies.some((p) => p.pharmacyId === sc.expect.pharmacy![1]));
      assert.ok(sc.say.length > 0 && sc.expect.state.length > 0);
    });
  }
});
