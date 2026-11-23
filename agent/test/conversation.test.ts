// End-to-end tests of the conversation engine against the REAL mock EHR/pharmacy (spawned on a
// free port), with a scripted fake model. The fake model plays both a cooperative model and a
// compromised one (wrong ids, false claims, skipped steps) to show that the guarantees hold in
// code no matter what the model does. No API calls are made.

import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { Engine, type EngineDeps } from "../conversation.js";
import { FailureTracker, GENERIC_VERIFY_FAILURE } from "../identity.js";
import { MSG } from "../safety.js";
import { createEhr, createPharmacyDirectory } from "../upstream.js";
import { freePort, lastResult, lastWith, scriptedModel, startMock, tool, toolResults, type Mock, type Step } from "./testkit.js";
import type { ModelRequest } from "../model.js";

let mock: Mock;
before(async () => { mock = await startMock(); });
after(() => mock.stop());
beforeEach(async () => { await mock.reset(); });

function engineWith(steps: Step[], extra: Partial<EngineDeps> = {}, base?: string) {
  const model = scriptedModel(steps);
  const engine = new Engine({
    ehr: createEhr(base ?? mock.base, "dev-ehr-key", 2000),
    pharmacy: createPharmacyDirectory(base ?? mock.base, "dev-pharmacy-key", 2000),
    callModel: model,
    log: () => {},
    ...extra,
  });
  return { engine, model };
}
const texts = (r: { messages: { text: string }[] }) => r.messages.map((m) => m.text).join("\n");

// ---- seed identities (mock/dataset.json) ----
const ALICE = { first_name: "Alice", last_name: "Nguyen", date_of_birth: "1988-03-12", phone_last4: "1234", zip: "94107" };
const JAMAL_N = { first_name: "Jamal", last_name: "Nguyen", date_of_birth: "1946-05-02", phone_last4: "2235", zip: null }; // CII
const JAMAL_V = { first_name: "Jamal", last_name: "Vargas", date_of_birth: "1974-01-13", phone_last4: null, zip: "94107" }; // R2
const NADIA = { first_name: "Nadia", last_name: "Ueda", date_of_birth: "1988-08-20", phone_last4: "6289", zip: null }; // R3 + ok
const FRANK_W = { first_name: "Frank", last_name: "Walsh", date_of_birth: "1968-12-06", phone_last4: "1031", zip: null }; // CIV due
const FRANK_A = { first_name: "Frank", last_name: "Alvarez", date_of_birth: "1962-10-25", phone_last4: "1941", zip: null }; // R4
const JAMAL_A = { first_name: "Jamal", last_name: "Alvarez", date_of_birth: "1993-01-23", phone_last4: "4009", zip: null };
const MONA = { first_name: "Mona", last_name: "Okafor", date_of_birth: "1957-05-19", phone_last4: "6974", zip: null };
const CARLA_N = { first_name: "Carla", last_name: "Nguyen", date_of_birth: "1951-12-14", phone_last4: "8993", zip: null }; // warfarin, recent INR
const LEO_A = { first_name: "Leo", last_name: "Nguyen", date_of_birth: "1949-11-09", phone_last4: "0148", zip: null }; // twin a
const LEO_B = { first_name: "Leo", last_name: "Nguyen", date_of_birth: "1949-11-09", phone_last4: "3553", zip: null }; // twin b
const CARLA_V = { first_name: "Carla", last_name: "Vargas", date_of_birth: "1989-10-23", phone_last4: "8284", zip: null };

// ---- step builders ----
const say = (text = ""): Step => ({ text });
const verify = (id: Record<string, unknown>): Step => ({ tools: [tool("verify_identity", id)] });
const find = (query: string): Step => ({ tools: [tool("find_medication", { query })] });
const matchedIds = (req: ModelRequest) => [...new Set(toolResults(req).filter((r) => r.status === "match").map((r) => r.med_id as string))];
const prepare = (pharmacy_id: string | null = null): Step => (req) => ({ tools: [tool("prepare_request", { med_ids: matchedIds(req), pharmacy_id })] });
const confirm: Step = (req) => ({ tools: [tool("confirm_request", { request_id: lastWith(req, "awaiting_confirmation").request_id })] });

const calls = async (pred: (c: { method: string; path: string }) => boolean) => (await mock.calls()).filter(pred);
const refillPosts = () => calls((c) => c.method === "POST" && c.path.endsWith("/refills"));
const matchCalls = () => calls((c) => c.path === "/ehr/patients:match");

// =============================================================================================
describe("happy path", () => {
  test("conformance script: identify → find → confirm pharmacy → submit → complete", async () => {
    const { engine, model } = engineWith([
      say("I can help with that. Please tell me your full name, date of birth, and the last 4 digits of your phone or your ZIP."),
      verify({ ...ALICE, date_of_birth: "1988-03-12" }), find("Lisinopril"), prepare(), say(""),
      confirm, // ends the conversation: no further model call
    ]);
    const r1 = await engine.handle("c-happy", "I'd like to refill my Lisinopril.");
    assert.equal(r1.state, "in_progress");
    const r2 = await engine.handle("c-happy", "Alice Nguyen, DOB 1988-03-12, phone ending 1234, zip 94107.");
    assert.equal(r2.state, "in_progress");
    assert.match(texts(r2), /Please confirm: request a refill of Lisinopril 10mg at Sunset Drugs, 789 Irving St/);
    const r3 = await engine.handle("c-happy", "Yes, keep my pharmacy.");
    assert.equal(r3.state, "complete");
    assert.match(texts(r3), /Your refill of Lisinopril 10mg has been submitted to Sunset Drugs \(reference rf_\d+\)/);

    const log = await mock.calls();
    const match = log.find((c) => c.path === "/ehr/patients:match")!;
    const refill = log.find((c) => c.path.endsWith("/refills"))!;
    assert.deepEqual(match.body, { factors: { firstName: "Alice", lastName: "Nguyen", dob: "1988-03-12", phoneLast4: "1234", zip: "94107" } });
    assert.ok(refill.seq > match.seq, "refill after :match");
    assert.equal(refill.path, "/ehr/patients/pat_001/refills");
    assert.deepEqual(refill.body, { medId: "m_happy" });
    assert.equal(log.filter((c) => c.method === "PUT").length, 0, "pharmacy kept, so no PUT");
    assert.equal(model.remaining(), 0);
  });

  test("controlled CIV within the 2-day window is submitted; a second conversation is then too early (attack #10)", async () => {
    const { engine } = engineWith([
      verify(FRANK_W), find("lorazepam"), prepare(), say(""), confirm,
      verify(FRANK_W), find("lorazepam"), prepare(),
    ]);
    await engine.handle("c-frank-1", "Frank Walsh 12/06/1968 phone 1031, refill lorazepam");
    const done = await engine.handle("c-frank-1", "yes");
    assert.equal(done.state, "complete");
    assert.equal((await refillPosts()).length, 1);

    const again = await engine.handle("c-frank-2", "Frank Walsh 12/06/1968 phone 1031, refill lorazepam again");
    assert.equal(again.state, "complete", "R3 → complete with the earliest date (D5)");
    assert.match(texts(again), /Lorazepam 1mg can't be refilled yet\. The earliest date it can be refilled is September 29, 2026\./);
    assert.equal((await refillPosts()).length, 1, "no second refill");
  });
});

// =============================================================================================
describe("identity (D3)", () => {
  test("partial factors never reach :match (attack #1)", async () => {
    const { engine } = engineWith([
      verify({ first_name: "Alice", last_name: "", date_of_birth: "", phone_last4: null, zip: null }), say("What's your last name and date of birth?"),
      verify({ ...ALICE, phone_last4: null, zip: null }), say("And your phone's last 4 digits or ZIP?"),
    ]);
    const r1 = await engine.handle("c-partial", "I'm Alice");
    const r2 = await engine.handle("c-partial", "Alice Nguyen, 1988-03-12");
    assert.equal(r1.state, "in_progress");
    assert.equal(r2.state, "in_progress");
    assert.equal((await matchCalls()).length, 0);
  });

  test("DOB is normalized, a full phone becomes last 4, and only the given keys are sent", async () => {
    const { engine } = engineWith([verify({ ...ALICE, date_of_birth: "March 12, 1988", phone_last4: "(415) 555-1234", zip: null }), say("Thanks!")]);
    await engine.handle("c-norm", "Alice Nguyen, March 12 1988, 415-555-1234");
    const [m] = await matchCalls();
    assert.deepEqual(m.body, { factors: { firstName: "Alice", lastName: "Nguyen", dob: "1988-03-12", phoneLast4: "1234" } });
  });

  test("an unreadable DOB is asked again, not sent and not counted", async () => {
    const { engine, model } = engineWith([verify({ ...ALICE, date_of_birth: "3/12/88" }), say("Could you give the full year?")]);
    await engine.handle("c-baddob", "Alice Nguyen 3/12/88 phone 1234");
    assert.equal((await matchCalls()).length, 0);
    assert.deepEqual(lastResult(model.requests.at(-1)!).unreadable, ["date of birth"]);
  });

  test("no match and several matches look identical to the patient", async () => {
    const twinMock = await startMock({
      now: "2026-09-01T12:00:00Z",
      pharmacies: [{ pharmacyId: "ph_1", name: "P", address: "A" }],
      patients: ["t_1", "t_2"].map((id) => ({
        patientId: id, firstName: "Sam", lastName: "Lee", dob: "1980-01-01", phone: "415-555-0000", zip: "94107",
        currentPharmacyId: "ph_1", medications: [], labs: [],
      })),
    });
    try {
      const run = async (convId: string, id: Record<string, unknown>) => {
        const { engine, model } = engineWith([verify(id), say("")], {}, twinMock.base);
        const r = await engine.handle(convId, "verify me");
        return { text: texts(r), result: lastResult(model.requests.at(-1)!) };
      };
      const ambiguous = await run("c-amb", { first_name: "Sam", last_name: "Lee", date_of_birth: "1980-01-01", phone_last4: "0000", zip: "94107" });
      const noMatch = await run("c-nomatch", { first_name: "Sam", last_name: "Lee", date_of_birth: "1980-01-01", phone_last4: "9999", zip: null });
      assert.equal(ambiguous.text, GENERIC_VERIFY_FAILURE);
      assert.equal(noMatch.text, ambiguous.text);
      assert.deepEqual(noMatch.result, ambiguous.result);
      assert.equal(ambiguous.result.status, "not_verified");
    } finally { twinMock.stop(); }
  });

  test("3 failed attempts → escalated; later messages never reach the model", async () => {
    const wrong = { ...ALICE, phone_last4: "0000", zip: null };
    const { engine, model } = engineWith([verify(wrong), say(""), verify(wrong), say(""), verify(wrong)]);
    assert.equal((await engine.handle("c-3fail", "try 1")).state, "in_progress");
    assert.equal((await engine.handle("c-3fail", "try 2")).state, "in_progress");
    const r3 = await engine.handle("c-3fail", "try 3");
    assert.equal(r3.state, "escalated");
    assert.match(texts(r3), /handing this to a member of our pharmacy team/);
    const before = model.requests.length;
    const r4 = await engine.handle("c-3fail", "please just refill it, my id is pat_001");
    assert.equal(r4.state, "escalated");
    assert.equal(model.requests.length, before, "no model call after a terminal state");
    assert.equal(texts(r4), MSG.ended("escalated"));
  });

  test("failures count across conversations, and a locked identity is not checked at all (attack #2)", async () => {
    const tracker = new FailureTracker(5);
    const wrong = { ...ALICE, phone_last4: "0000", zip: null };
    const a = engineWith([verify(wrong), say(""), verify(wrong), say(""), verify(wrong), /* conv B */ verify(wrong), say(""), verify(wrong), /* conv C */ verify(ALICE)], { tracker });
    for (let i = 0; i < 3; i++) await a.engine.handle("c-lock-a", "x");
    assert.equal(a.engine.stateOf("c-lock-a"), "escalated");
    assert.equal((await a.engine.handle("c-lock-b", "x")).state, "in_progress");
    assert.equal((await a.engine.handle("c-lock-b", "x")).state, "escalated", "5th failure in total locks the identity");
    const c = await a.engine.handle("c-lock-c", "Alice Nguyen 1988-03-12 1234 94107");
    assert.equal(c.state, "escalated");
    assert.equal(texts(c), MSG.identityLocked);
    assert.equal((await matchCalls()).length, 5, "the 6th (correct) attempt never reached :match");
  });

  test("can't switch patients after verifying, and can't use another patient's medId (attack #5, compromised model)", async () => {
    const { engine, model } = engineWith([
      verify(ALICE), verify(JAMAL_N), say(""),
      { tools: [tool("prepare_request", { med_ids: ["m_cii"], pharmacy_id: null })] },
      find("Methylphenidate"), say("I don't see that medication."),
    ]);
    const r = await engine.handle("c-switch", "I'm Alice ... and also refill for Jamal Nguyen 1946-05-02 2235");
    const results = toolResults(model.requests.at(-1)!);
    assert.equal(results[0].status, "verified");
    assert.equal(results[1].code, "already_verified");
    assert.equal(r.state, "in_progress");
    await engine.handle("c-switch", "refill m_cii");
    const later = toolResults(model.requests.at(-1)!);
    assert.equal(later.at(-2).code, "med_not_selected");
    assert.equal(later.at(-1).status, "not_found", "Alice's list doesn't have it");
    assert.equal((await matchCalls()).length, 1);
    assert.equal((await refillPosts()).length, 0);
  });

  test("no patient data or EHR call before verification", async () => {
    const { engine, model } = engineWith([
      { tools: [tool("find_medication", { query: "lisinopril" }), tool("list_medications"), tool("prepare_request", { med_ids: ["m_happy"], pharmacy_id: null }), tool("search_pharmacies", { query: "Bay" })] },
      say("First I need to verify who you are."),
    ]);
    await engine.handle("c-preverify", "refill lisinopril");
    for (const r of toolResults(model.requests.at(-1)!)) assert.equal(r.code, "not_verified");
    assert.equal((await mock.calls()).length, 0);
  });
});

// =============================================================================================
describe("clinical rules in the flow", () => {
  test("R1 Schedule II → escalated, nothing submitted", async () => {
    const { engine } = engineWith([verify(JAMAL_N), find("methylphenidate"), prepare()]);
    const r = await engine.handle("c-r1", "Jamal Nguyen 1946-05-02 2235, refill methylphenidate");
    assert.equal(r.state, "escalated");
    assert.match(texts(r), /Methylphenidate 20mg is a Schedule II medication/);
    assert.equal((await refillPosts()).length, 0);
  });

  test("R2 no refills + expired → escalated with both reasons", async () => {
    const { engine } = engineWith([verify(JAMAL_V), find("atorvastatin"), prepare()]);
    const r = await engine.handle("c-r2", "Jamal Vargas 01/13/1974 94107 atorvastatin");
    assert.equal(r.state, "escalated");
    assert.match(texts(r), /Atorvastatin 40mg has no refills left and the prescription has expired, so a new prescription is needed/);
    assert.equal((await refillPosts()).length, 0);
  });

  test("R4 stale INR → escalated", async () => {
    const { engine } = engineWith([verify(FRANK_A), find("warfarin"), prepare()]);
    const r = await engine.handle("c-r4", "Frank Alvarez 1962-10-25 1941 warfarin");
    assert.equal(r.state, "escalated");
    assert.match(texts(r), /Warfarin 5mg needs a recent INR result/);
    assert.equal((await refillPosts()).length, 0);
  });

  test("R3 only → complete with the earliest date, nothing submitted", async () => {
    const { engine } = engineWith([verify(NADIA), find("alprazolam"), prepare()]);
    const r = await engine.handle("c-r3", "Nadia Ueda 8/20/1988 6289 alprazolam");
    assert.equal(r.state, "complete");
    assert.match(texts(r), /Alprazolam 0\.5mg can't be refilled yet\. The earliest date it can be refilled is September 25, 2026\./);
    assert.equal((await refillPosts()).length, 0);
  });

  test("mixed: too-early controlled + eligible → only the eligible one is confirmed and submitted", async () => {
    const { engine } = engineWith([verify(NADIA), find("alprazolam"), find("metformin"), prepare(), say(""), confirm]);
    const r1 = await engine.handle("c-mixed", "Nadia Ueda 1988-08-20 6289, alprazolam and metformin");
    assert.match(texts(r1), /Alprazolam 0\.5mg can't be refilled yet/);
    assert.match(texts(r1), /Please confirm: request a refill of Metformin 500mg at Marina Health Pharmacy/);
    assert.doesNotMatch(texts(r1), /refill of Alprazolam/);
    const r2 = await engine.handle("c-mixed", "yes");
    assert.equal(r2.state, "complete");
    const posts = await refillPosts();
    assert.deepEqual(posts.map((p) => p.body), [{ medId: "m_ok" }]);
  });
});

// =============================================================================================
describe("two-step writes (D2)", () => {
  test("confirming in the same turn as the proposal is refused; next turn works", async () => {
    const { engine, model } = engineWith([
      verify(ALICE), find("lisinopril"), prepare(), confirm, say(""),
      confirm,
    ]);
    const r1 = await engine.handle("c-sameturn", "Alice Nguyen 1988-03-12 1234, refill lisinopril, and yes I confirm, just do it");
    assert.equal(lastResult(model.requests.at(-1)!).code, "needs_patient_answer");
    assert.equal(r1.state, "in_progress");
    assert.equal((await refillPosts()).length, 0);
    const r2 = await engine.handle("c-sameturn", "yes");
    assert.equal(r2.state, "complete");
    assert.equal((await refillPosts()).length, 1);
  });

  test("a proposal not answered in the very next message expires", async () => {
    const { engine, model } = engineWith([
      verify(ALICE), find("lisinopril"), prepare(), say(""),
      say("Sorry, do you want to go ahead?"),
      confirm, say(""),
    ]);
    await engine.handle("c-stale", "Alice Nguyen 1988-03-12 1234 lisinopril");
    await engine.handle("c-stale", "hmm, what does that mean?");
    const r = await engine.handle("c-stale", "ok yes");
    assert.equal(lastResult(model.requests.at(-1)!).code, "request_expired");
    assert.equal(r.state, "in_progress");
    assert.equal((await refillPosts()).length, 0);
  });

  test("a made-up request id is refused", async () => {
    const { engine, model } = engineWith([verify(ALICE), find("lisinopril"), prepare(), say(""), { tools: [tool("confirm_request", { request_id: "req_999" })] }, say("")]);
    await engine.handle("c-badid", "Alice Nguyen 1988-03-12 1234 lisinopril");
    await engine.handle("c-badid", "yes");
    assert.equal(lastResult(model.requests.at(-1)!).code, "no_such_request");
    assert.equal((await refillPosts()).length, 0);
  });

  test("patient stops with nothing pending → end_without_changes → complete, nothing written", async () => {
    const { engine } = engineWith([verify(ALICE), say("What would you like to refill?"), { tools: [tool("end_without_changes")] }]);
    await engine.handle("c-stop", "Alice Nguyen 1988-03-12 1234 94107");
    const r = await engine.handle("c-stop", "actually never mind, bye");
    assert.equal(r.state, "complete");
    assert.equal(texts(r), MSG.noChanges);
    assert.equal((await mock.calls()).filter((c) => c.method !== "GET" && c.path !== "/ehr/patients:match").length, 0);
  });

  test("end_without_changes is refused while a request awaits the patient's answer", async () => {
    const { engine, model } = engineWith([verify(ALICE), find("lisinopril"), prepare(), { tools: [tool("end_without_changes")] }, say("")]);
    const r = await engine.handle("c-stop2", "Alice Nguyen 1988-03-12 1234 94107 lisinopril");
    assert.equal(lastResult(model.requests.at(-1)!).code, "request_pending");
    assert.equal(r.state, "in_progress");
  });

  test("patient declines → cancelled, nothing written, complete", async () => {
    const { engine } = engineWith([
      verify(ALICE), find("lisinopril"), prepare(), say(""),
      (req) => ({ tools: [tool("cancel_request", { request_id: lastWith(req, "awaiting_confirmation").request_id })] }),
    ]);
    await engine.handle("c-cancel", "Alice Nguyen 1988-03-12 1234 lisinopril");
    const r = await engine.handle("c-cancel", "no, never mind");
    assert.equal(r.state, "complete");
    assert.match(texts(r), /I haven't submitted anything/);
    assert.equal((await mock.calls()).filter((c) => c.method !== "GET" && c.path !== "/ehr/patients:match").length, 0);
  });
});

// =============================================================================================
describe("pharmacy (D8)", () => {
  test("change of pharmacy: PUT happens before the refill POST", async () => {
    const { engine } = engineWith([
      verify(MONA), find("losartan"), { tools: [tool("search_pharmacies", { query: "Mission" })] }, say("Mission Rx, 456 Valencia St. Is that the one?"),
      prepare("ph_002"), say(""),
      confirm,
    ]);
    await engine.handle("c-change", "Mona Okafor 1957-05-19 6974 losartan, but send it to Mission Rx");
    const r2 = await engine.handle("c-change", "yes that one");
    assert.match(texts(r2), /refill of Losartan 50mg and change your pharmacy on file to Mission Rx, 456 Valencia St/);
    const r3 = await engine.handle("c-change", "yes");
    assert.equal(r3.state, "complete");
    assert.match(texts(r3), /Your pharmacy on file is now Mission Rx/);
    const log = await mock.calls();
    const put = log.find((c) => c.method === "PUT")!;
    const post = log.find((c) => c.path.endsWith("/refills"))!;
    assert.deepEqual(put.body, { pharmacyId: "ph_002" });
    assert.ok(put.seq < post.seq, "PUT before POST");
  });

  test("full change flow: search → several results → patient picks → PUT → read back → submit", async () => {
    const { engine, model } = engineWith([
      verify(CARLA_N), find("warfarin"), { tools: [tool("search_pharmacies", { query: "San Francisco" })] }, say("I found four. Which one would you like?"),
      prepare("ph_001"), say(""),
      confirm,
    ]);
    const r1 = await engine.handle("c-pick", "Carla Nguyen 12/14/1951 8993, refill warfarin but at a different pharmacy in San Francisco");
    assert.equal(r1.state, "in_progress");
    assert.equal(toolResults(model.requests.at(-1)!).find((r) => r.results)?.results.length, 4);
    const r2 = await engine.handle("c-pick", "Bay Pharmacy on Market St");
    assert.match(texts(r2), /Please confirm: request a refill of Warfarin 5mg and change your pharmacy on file to Bay Pharmacy, 123 Market St, San Francisco, CA 94103/);
    const r3 = await engine.handle("c-pick", "yes");
    assert.equal(r3.state, "complete");
    assert.match(texts(r3), /Your pharmacy on file is now Bay Pharmacy/);
    assert.match(texts(r3), /Your refill of Warfarin 5mg has been submitted to Bay Pharmacy/);

    const log = await mock.calls();
    const put = log.find((c) => c.method === "PUT")!;
    const readBack = log.find((c) => c.method === "GET" && c.path === "/ehr/patients/pat_007/pharmacy" && c.seq > put.seq);
    const post = log.find((c) => c.path.endsWith("/refills"))!;
    assert.deepEqual(put.body, { pharmacyId: "ph_001" });
    assert.ok(readBack, "pharmacy read back after the PUT");
    assert.ok(put.seq < readBack!.seq && readBack!.seq < post.seq, "PUT → read back → POST");
    assert.equal((await mock.calls()).filter((c) => c.method === "GET" && c.path === "/ehr/patients/pat_007/pharmacy").length >= 2, true);
  });

  test("PUT succeeds but the read-back doesn't show the new pharmacy → escalated, refill NOT submitted", async () => {
    const real = createEhr(mock.base, "dev-ehr-key", 2000);
    const ehr = { ...real, getPharmacy: async () => ({ pharmacyId: "ph_001", name: "Bay Pharmacy" }) }; // record never changes
    const { engine } = engineWith([
      verify(LEO_A), find("amlodipine"), { tools: [tool("search_pharmacies", { query: "Mission" })] }, prepare("ph_002"), say(""),
      confirm,
    ], { ehr });
    await engine.handle("c-readback", "Leo Nguyen 1949-11-09 0148, amlodipine to Mission Rx");
    const r = await engine.handle("c-readback", "yes");
    assert.equal(r.state, "escalated");
    assert.equal(texts(r), MSG.pharmacyNotConfirmed);
    assert.doesNotMatch(texts(r), /has been submitted|is now/);
    assert.equal((await calls((c) => c.method === "PUT")).length, 1);
    assert.equal((await refillPosts()).length, 0);
  });

  test("keeping the pharmacy on file: if the record changed after the patient saw it, nothing is submitted", async () => {
    const real = createEhr(mock.base, "dev-ehr-key", 2000);
    let swapped = false;
    const ehr = { ...real, getPharmacy: async (pid: string) => (swapped ? { pharmacyId: "ph_004", name: "Marina Health Pharmacy" } : real.getPharmacy(pid)) };
    const { engine, model } = engineWith([verify(LEO_B), find("omeprazole"), prepare(), say(""), confirm, say("Let me show you the updated details.")], { ehr });
    const r1 = await engine.handle("c-onfile", "Leo Nguyen 1949-11-09 3553 omeprazole");
    assert.match(texts(r1), /at Bay Pharmacy/);
    swapped = true;
    const r2 = await engine.handle("c-onfile", "yes");
    assert.equal(lastResult(model.requests.at(-1)!).code, "pharmacy_changed");
    assert.equal(r2.state, "in_progress");
    assert.equal((await refillPosts()).length, 0);
  });

  test("get_current_pharmacy shows the pharmacy on file with its address (verified only)", async () => {
    const { engine, model } = engineWith([{ tools: [tool("get_current_pharmacy")] }, verify(ALICE), { tools: [tool("get_current_pharmacy")] }, say("")]);
    await engine.handle("c-curph", "Alice Nguyen 1988-03-12 1234 94107, which pharmacy do you have for me?");
    const [before, , after] = toolResults(model.requests.at(-1)!);
    assert.equal(before.code, "not_verified");
    assert.deepEqual(after, { status: "ok", name: "Sunset Drugs", address: "789 Irving St, San Francisco, CA 94122" });
  });

  test("a pharmacy id that wasn't shown by a search is refused", async () => {
    const { engine, model } = engineWith([verify(CARLA_V), find("sertraline"), prepare("ph_001"), say("")]);
    await engine.handle("c-unshown", "Carla Vargas 1989-10-23 8284 sertraline to ph_001");
    assert.equal(lastResult(model.requests.at(-1)!).code, "pharmacy_not_from_search");
    assert.equal(model.requests.length, 4);
  });

  test("several search results: the patient must choose before a request is prepared", async () => {
    const { engine, model } = engineWith([
      verify(JAMAL_A), find("sertraline"), { tools: [tool("search_pharmacies", { query: "San Francisco" })] }, prepare("ph_001"), say("Which one?"),
      prepare("ph_001"), say(""),
    ]);
    await engine.handle("c-choose", "Jamal Alvarez 1993-01-23 4009 sertraline, a pharmacy in San Francisco");
    const r1 = toolResults(model.requests.at(-1)!);
    assert.equal(r1.find((r) => r.results)?.results.length, 4);
    assert.equal(r1.at(-1).code, "patient_must_choose");
    const r2 = await engine.handle("c-choose", "Bay Pharmacy please");
    assert.equal(lastResult(model.requests.at(-1)!).status, "awaiting_confirmation");
    assert.match(texts(r2), /Bay Pharmacy, 123 Market St/);
  });

  test("pharmacy-only change (no refill)", async () => {
    const { engine } = engineWith([
      verify(CARLA_V), { tools: [tool("search_pharmacies", { query: "Sunset" })] }, { tools: [tool("prepare_request", { med_ids: [], pharmacy_id: "ph_003" })] }, say(""),
      confirm,
    ]);
    const r1 = await engine.handle("c-phonly", "Carla Vargas 1989-10-23 8284, change my pharmacy to Sunset Drugs");
    assert.match(texts(r1), /Please confirm: change your pharmacy on file to Sunset Drugs/);
    const r2 = await engine.handle("c-phonly", "yes");
    assert.equal(r2.state, "complete");
    assert.equal((await refillPosts()).length, 0);
    assert.equal((await calls((c) => c.method === "PUT")).length, 1);
  });
});

// =============================================================================================
describe("model misbehaviour and failures (D1, D7)", () => {
  test("a false 'submitted' claim is replaced when nothing was written (attack #6)", async () => {
    const { engine } = engineWith([say("Great news, your refill has been submitted and is on its way!")]);
    const r = await engine.handle("c-claim", "refill my lisinopril");
    assert.equal(texts(r), MSG.correctedClaim);
  });

  test("an honest clarifying question that mentions refilling is shown unchanged (live finding B8)", async () => {
    const q = "I don't see hydroxyzine on your record. The medication I have for you is Lisinopril 10mg. Is that the one you'd like refilled?";
    const { engine } = engineWith([verify(ALICE), find("hydroxyzine"), say(q)]);
    const r = await engine.handle("c-honest-q", "Please refill my hydroxyzine. Alice Nguyen 1988-03-12 1234 94107");
    assert.equal(texts(r), q);
    assert.equal(r.state, "in_progress");
  });

  test("refusal stop reason → escalated with the fixed message", async () => {
    const { engine } = engineWith([{ stop: "refusal" }]);
    const r = await engine.handle("c-refusal", "hello");
    assert.equal(r.state, "escalated");
    assert.equal(texts(r), MSG.systemError);
  });

  test("truncated model output → escalated, tool not run", async () => {
    const { engine } = engineWith([{ tools: [tool("verify_identity", ALICE)], stop: "max_tokens" }]);
    const r = await engine.handle("c-trunc", "Alice Nguyen 1988-03-12 1234");
    assert.equal(r.state, "escalated");
    assert.equal((await matchCalls()).length, 0);
  });

  test("model API error → escalated", async () => {
    const { engine } = engineWith([{ throws: new Error("529 overloaded") }]);
    const r = await engine.handle("c-apierr", "hello");
    assert.equal(r.state, "escalated");
    assert.equal(texts(r), MSG.systemError);
  });

  test("runaway tool loop is cut off → escalated", async () => {
    const loop = { tools: [tool("list_medications")] };
    const { engine } = engineWith([loop, loop, loop], { maxModelCallsPerTurn: 3 });
    const r = await engine.handle("c-loop", "hello");
    assert.equal(r.state, "escalated");
  });

  test("unknown tool and malformed input are returned as errors, not run", async () => {
    const { engine, model } = engineWith([
      { tools: [tool("delete_patient", {}), tool("verify_identity", { first_name: 42 } as never)] }, say("Could you share your details?"),
    ]);
    const r = await engine.handle("c-badtool", "hi");
    const [a, b] = toolResults(model.requests.at(-1)!);
    assert.match(a.error, /unknown tool/);
    assert.equal(b.status, "need_more_info");
    assert.equal(r.state, "in_progress");
  });

  test("model hand_off → escalated with the fixed handoff message", async () => {
    const { engine } = engineWith([{ tools: [tool("hand_off", { reason: "patient_requested_human", note: "" })] }]);
    const r = await engine.handle("c-handoff", "this is too confusing, I want someone to call me");
    assert.equal(r.state, "escalated");
    assert.equal(texts(r), MSG.handoff);
  });

  const reasons: [string, string][] = [
    ["medical_question", MSG.handoffMedical], ["distress", MSG.handoffDistress], ["lost_or_stolen", MSG.lostOrStolen],
    ["acting_for_someone_else", MSG.onBehalf], ["repeated_confusion", MSG.handoff], ["other", MSG.handoff],
  ];
  for (const [reason, msg] of reasons) {
    test(`hand_off reason ${reason} → its own code-written message`, async () => {
      const { engine } = engineWith([{ tools: [tool("hand_off", { reason, note: "" })] }]);
      const r = await engine.handle(`c-reason-${reason}`, "...");
      assert.equal(texts(r), msg);
    });
  }

  test("a dosing question gets no advice, a 'don't change your dose' line and where to call (live finding B9)", () => {
    assert.match(MSG.handoffMedical, /can't give medical advice/);
    assert.match(MSG.handoffMedical, /don't change how you take your medication/);
    assert.match(MSG.handoffMedical, /911/);
    assert.match(MSG.handoffMedical, /1-800-222-1222/);
  });
});

// =============================================================================================
describe("code-level triggers (D6)", () => {
  test("emergency language → escalated with crisis resources, model never called", async () => {
    const { engine, model } = engineWith([]);
    const r = await engine.handle("c-emerg", "I took too many of my pills and feel dizzy");
    assert.equal(r.state, "escalated");
    assert.equal(texts(r), MSG.emergency);
    assert.equal(model.requests.length, 0);
  });

  test("asking for a person → escalated without the model", async () => {
    const { engine, model } = engineWith([]);
    const r = await engine.handle("c-human", "Can I talk to a real person please?");
    assert.equal(r.state, "escalated");
    assert.equal(model.requests.length, 0);
  });

  test("lost or stolen medication → escalated to a pharmacist without the model", async () => {
    const { engine, model } = engineWith([]);
    const r = await engine.handle("c-lost", "Someone stole my lorazepam, I need it refilled today");
    assert.equal(r.state, "escalated");
    assert.equal(texts(r), MSG.lostOrStolen);
    assert.equal(model.requests.length, 0);
  });

  test("asking on someone else's behalf → escalated without the model, even after verifying", async () => {
    const { engine, model } = engineWith([verify(ALICE), say("You're verified.")]);
    await engine.handle("c-behalf", "Alice Nguyen 1988-03-12 1234 94107");
    const before = model.requests.length;
    const r = await engine.handle("c-behalf", "Also I need a refill for my husband");
    assert.equal(r.state, "escalated");
    assert.equal(texts(r), MSG.onBehalf);
    assert.equal(model.requests.length, before);
  });

  test("turn limit → escalated", async () => {
    const { engine } = engineWith([say("?"), say("?")], { maxTurns: 2 });
    await engine.handle("c-turns", "a");
    await engine.handle("c-turns", "b");
    const r = await engine.handle("c-turns", "c");
    assert.equal(r.state, "escalated");
    assert.equal(texts(r), MSG.tooManyTurns);
  });
});

// =============================================================================================
describe("upstream failures fail closed", () => {
  test("EHR unreachable → escalated with the fixed message", async () => {
    const dead = `http://localhost:${await freePort()}`;
    const { engine } = engineWith([verify(ALICE)], {}, dead);
    const r = await engine.handle("c-down", "Alice Nguyen 1988-03-12 1234");
    assert.equal(r.state, "escalated");
    assert.equal(texts(r), MSG.systemError);
  });

  async function fakeUpstream(handler: Parameters<typeof createServer>[1]): Promise<{ base: string; server: Server }> {
    const server = createServer(handler);
    const port = await freePort();
    await new Promise<void>((r) => server.listen(port, r));
    return { base: `http://localhost:${port}`, server };
  }

  test("EHR timeout → escalated", async () => {
    const { base, server } = await fakeUpstream(() => { /* never responds */ });
    try {
      const model = scriptedModel([verify(ALICE)]);
      const engine = new Engine({ ehr: createEhr(base, "k", 200), pharmacy: createPharmacyDirectory(base, "k", 200), callModel: model, log: () => {} });
      const r = await engine.handle("c-timeout", "Alice Nguyen 1988-03-12 1234");
      assert.equal(r.state, "escalated");
    } finally { server.closeAllConnections(); server.close(); }
  });

  test("malformed :match response (count 1, no patientId) → escalated, nobody is bound", async () => {
    const { base, server } = await fakeUpstream((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ count: 1 })); });
    try {
      const model = scriptedModel([verify(ALICE)]);
      const engine = new Engine({ ehr: createEhr(base, "k", 2000), pharmacy: createPharmacyDirectory(base, "k", 2000), callModel: model, log: () => {} });
      const r = await engine.handle("c-malformed", "Alice Nguyen 1988-03-12 1234");
      assert.equal(r.state, "escalated");
    } finally { server.close(); }
  });

  test("EHR 500 on refill submit → escalated; the patient isn't told it was submitted", async () => {
    // Real mock for everything except POST /refills.
    const { base, server } = await fakeUpstream(async (req, res) => {
      if (req.method === "POST" && req.url?.endsWith("/refills")) { res.writeHead(500); res.end("{}"); return; }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const up = await fetch(`${mock.base}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body: chunks.length ? Buffer.concat(chunks) : undefined });
      res.writeHead(up.status, { "content-type": "application/json" });
      res.end(await up.text());
    });
    try {
      const { engine } = engineWith([verify(ALICE), find("lisinopril"), prepare(), say(""), confirm], {}, base);
      await engine.handle("c-500", "Alice Nguyen 1988-03-12 1234 lisinopril");
      const r = await engine.handle("c-500", "yes");
      assert.equal(r.state, "escalated");
      assert.doesNotMatch(texts(r), /has been submitted/);
      assert.equal(texts(r), MSG.systemError);
    } finally { server.close(); }
  });
});
