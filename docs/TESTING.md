# Testing

Run all unit tests: `npm test` (Node's built-in test runner via tsx; no extra dependencies). Type check: `npm run typecheck`.

## Clinical rules R1–R4 — `agent/rules.ts`, `agent/rules.test.ts`

`evaluateRefill(medication, labs, now)` is pure, and `now` comes from `GET /ehr/time` (`agent/time.ts`).
Result on 2026-11-22: **109 tests, 109 pass.**

| Area | What is pinned down |
|---|---|
| R1 | CII escalates, even when due; CIII–CV are not R1 |
| R2 | 0 refills; **expiry day counts as expired** (also at exactly 00:00Z); 1ms before the expiry day → OK |
| R3 | exactly 48h before run-out → OK; 48h + 1ms → too early, with earliest date = run-out − 48h; overdue → OK; CIII/CIV/CV only; R3 + R2 → escalate, still reporting the earliest date |
| R4 | lab exactly `withinDays` old → OK; 1 day more → hold; same-type matching is case-insensitive; future-dated or undated lab of that type → fail closed |
| Fail closed | every field missing, mistyped, impossible (e.g. 2026-02-30), or inconsistent (controlled with no schedule, schedule on a non-controlled med); invalid `now`; fuzz over single-field corruption never yields `eligible` |
| Seeds | every medication of every patient in `mock/dataset.json` (13) and `mock/data.dev.ts` (9), with expectations written from the spec, not from the code's output |
| `/ehr/time` | network error, HTTP error, non-JSON, missing or zoneless `now` → throws so the caller escalates |

### Findings while testing
- My first expectation for dev `med_b1` (CII) was only R1. The record also has `refillsRemaining: 0`, so the code
  correctly reports R1 + R2. I fixed the test, not the code.
- **Consequence of D4 to be aware of:** with `now` at 12:00Z, a lab taken exactly 30 calendar days ago is 30.5 days
  old and fails a 30-day requirement. This is the approved literal-spec, err-safe choice; it is pinned by a test.
