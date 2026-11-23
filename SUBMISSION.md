# Submission

A locally running prescription-refill agent. **Claude talks to the patient and chooses tools. Code
enforces identity, the clinical rules, every write to the EHR, and the conversation state.**

Further detail: `docs/DECISIONS.md` (D1–D13), `docs/SAFETY.md` (failure and safety notes),
`docs/PROBES.md` (what we tried to break and what broke), `docs/RISKS.md` (risk register),
`docs/TESTING.md` (test inventory).

---

## How to run
```
npm install
npm run mock          # terminal 1: mock EHR + pharmacy on :4010
npm run agent         # terminal 2: the agent on :5050 (needs ANTHROPIC_API_KEY)
npm run conformance   # terminal 3: the provided contract check
```
Other commands:
```
npm test              # 433 offline tests: unit, end-to-end against a spawned mock, hostile input,
                      # misbehaving-model guards. No API key and no running servers needed (~1.5 s).
npm run typecheck     # tsc --noEmit
npm run chat          # interactive manual testing against the running agent (/new /empty /raw /long /quit)
npm run scenarios     # 19 live natural-language conversations against the running agent + mock,
                      # each checked against the mock's call log (about $0.40 for all 19)
REDACT_NAMES="…" npm run ai-log   # copy + redact the session transcripts into docs/ai-log/
```
- **Configuration:** the agent reads `.env` if it exists (git-ignored); real environment variables take
  precedence. `.env.example` lists every variable name.
- **Startup log:** the first JSON line shows `"mode":"llm"` when `ANTHROPIC_API_KEY` is set. Without a key the
  server still starts, and every conversation hands off with a fixed message instead of crashing.
- **Restart the agent between runs that reuse the same patient.** It remembers refills it has already
  submitted for the life of the process (see "Warnings disposition", R-07).

## Running my agent (so Artera can run it to evaluate)
- **Exact command to start the agent:** `npm run agent`
- **Environment variables (names only):**
  - Required: `ANTHROPIC_API_KEY`
  - Optional, with defaults:

    | Variable | Default |
    |---|---|
    | `MODEL_ID` | `claude-opus-5-5` |
    | `MODEL_EFFORT` | `medium` |
    | `AGENT_PORT` | `5050` |
    | `EHR_BASE_URL` | `http://localhost:4010` |
    | `PHARMACY_BASE_URL` | `http://localhost:4010` |
    | `EHR_API_KEY` | `dev-ehr-key` |
    | `PHARMACY_API_KEY` | `dev-pharmacy-key` |
    | `UPSTREAM_TIMEOUT_MS` | `8000` |
    | `MODEL_TIMEOUT_MS` | `60000` |

- **Model provider + model id + version:** Anthropic, **`claude-opus-5-5`** (Claude Opus 5.5), Messages API
  via `@anthropic-ai/sdk` **1.12.0**.
- **Settings** (`agent/model.ts`, `buildRequest`; unit-tested):

  | Setting | Value |
  |---|---|
  | `output_config.effort` | `"medium"` (set explicitly) |
  | Thinking | Adaptive; always on for this model, so not sent |
  | `max_tokens` | 8000 |
  | `tool_choice` | `{type: "auto"}` (forced tool choice isn't supported on this model) |
  | Tools | 10, all `strict: true` with `additionalProperties: false` |
  | Prompt caching | `cache_control: {type: "ephemeral"}` |
  | Refusal fallback | `betas: ["server-side-fallback-2026-07-01"]`, `fallbacks: "default"` (see the note below) |
  | Client | `timeout` 60 s, `maxRetries` 2 |
  | Sampling | No `temperature` / `top_p` / `top_k` (not accepted by this model) |

  - **Refusal fallback:** if a safety classifier declines, the API may re-run that request on a fallback model of
    its choosing. A refusal that survives the fallback still ends in a handoff.
  - **Measured cost:** conformance about $0.03; a typical refill conversation $0.02–0.06.
- **Transcripts:** the complete Claude Code session transcripts are in `docs/ai-log/*.jsonl`.
  **Redacted:** the author's email, macOS username, name and Claude account/organization ids (no secrets
  were present). See `docs/ai-log/REDACTIONS.md`. Made with `npm run ai-log`, which re-scans the copies and
  fails if anything is left.

---

## Key design decisions

### The architecture (D1, D2): my decision, in my wording
> **"LLM talks, code enforces identity, rules and writes."** The model writes the replies to the patient
> and chooses which tool to call. **Code** owns and enforces identity, clinical rules R1–R4, every write
> (`PUT /pharmacy`, `POST /refills`), and conversation state. **No tool takes a `patientId` argument.**
> Writes are two-step: propose, commit on a later patient turn.

### The LLM layer (D12): my rule, in my wording
> **"The model may only act through tools, and code must guard every tool: no patient data before a unique
> match, no submit without a passing rule decision and a confirmed pharmacy, no patientId as a tool input."**

| Guard | How code enforces it |
|---|---|
| No patient data before a unique match | Every data tool refuses until `:match` returned `count === 1`. Even the "verified" result doesn't reveal the patient id. |
| No submit without a passing rule decision | R1–R4 re-run with fresh EHR data (time, meds, labs) **inside** `confirm_request`. Only medIds that `find_medication` returned are accepted. One submit per medication per conversation. |
| No submit without a confirmed pharmacy | Code shows the exact pharmacy name and address. Only the patient's very next message can confirm. Only ids from `search_pharmacies` are accepted. A change is PUT **and read back** before any refill. A kept pharmacy is re-checked at confirm time. |
| No patientId as a tool input | No tool schema declares one, and code rejects **any** undeclared field before a tool runs. `conv.patientId` is set in exactly one place, from `:match`. |

Each guard is attacked by a scripted misbehaving model in `agent/test/guards.test.ts`.

### The patient-safety decisions I approved after the adversarial review (D3–D9), as recorded
- **D3 Identity:** "Code requires first name + last name + date of birth + at least one of phone last 4 / zip,
  all present and well-formed, before it calls `:match`." "A patient is linked only when `count === 1`."
  "Failure messages are generic. They never reveal 'no match' vs 'more than one', or which detail was wrong."
  "3 failed attempts in a conversation → escalated." Failures are also counted across conversations. "No
  switching identity mid-conversation."
- **D4 Dates:** "a date-only field means 00:00 UTC on that date, compared against the exact instant from
  `GET /ehr/time`." "R2: expired if rxExpirationDate ≤ now, so a prescription is expired on its expiry day."
  "R3: decline if (lastFilledDate + daysSupply) − now > 48h." "R4: a lab counts if 0 ≤ now − takenAt ≤ withinDays × 24h."
  "Missing or unparseable data … → fail closed (escalate)."
- **D5 States:** "R1, R2 and R4 → escalated." "R3 → complete, telling the patient the earliest refill date."
  "Mixed results … submit the eligible ones, then escalated if any of them needs a human." "After a terminal
  state, code turns off every tool."
- **D6 Handoffs:** asks for a person; distress or self-harm; a medical or dosing question; lost or stolen;
  acting for someone else; repeated confusion; model or API failure. "The model may request a handoff at any
  time. Code may also force one."
- **D7:** "code appends a fixed sentence that states the true outcome." A reply claiming a write that didn't
  happen is replaced.
- **D8:** medications "match only against this patient's own list … Never auto-correct to a look-alike
  name". Pharmacies: "the pharmacyId must come from a directory search … If the search returns more than one
  result, the patient picks one."
- **D9:** "Conversation state is kept in memory." Failed attempts and submitted refills are shared across
  conversations.

### Other decisions
- **Authentication approach:** as in D3. Dates of birth are normalized from ISO, US month-first, unambiguous
  day-first, and written-out months; two-digit years are rejected. A full phone number is reduced to its last 4 digits, and ZIP+4 to 5 digits.
  Only the five documented `:match` keys are ever sent. Lockout: 3 failures per conversation, or 5 per name+DOB
  across conversations within 30 minutes.
- **How I enforce the clinical rules:** `agent/rules.ts` is one pure function of (medication, labs, now).
  It treats all EHR data as untrusted, fails closed on anything malformed or inconsistent, and returns every
  violation. It runs when a request is prepared and again inside the submit. It counts refills this agent already submitted as
  fills (the mock never updates the record). 98 boundary tests run against both seed datasets.
- **Code writes the outcome:** the confirmation request, every decline, submission, pharmacy change and
  handoff are fixed code-written sentences. The model's own text is limited to a short lead-in.
- **Code-level triggers before the model:** emergency or self-harm language, asking for a person, lost or stolen
  medication, and asking on someone else's behalf.
- **Failures fail closed:**
  - model refusal, truncation, API error or runaway tool loop;
  - EHR timeout (8 s), non-2xx status or malformed response.

  All of these end with a fixed handoff message, never a guess.
- **HTTP front door:**
  - bad JSON, a wrong shape, or empty, whitespace-only or over-2,000-character text → 400;
  - a body over 16 KB → 413;
  - rejected requests never touch the conversation;
  - messages for one conversation are processed one at a time.

---

## Patient-facing decisions

Every case below has an automated test, most of them also run live (`npm run scenarios`).

| Situation | What the patient gets | Why |
|---|---|---|
| Asks for a refill before identifying | A request for full name, date of birth, and phone last 4 or ZIP | No patient data before a unique match |
| Gives only part of their identity | A request for the missing items; nothing is checked | A partial lookup could "uniquely" match someone else (attack #1) |
| Details don't match, or match two people | The same generic message in both cases, naming no field | Don't help someone guess identities |
| 3 failed attempts (or 5 across conversations) | "I can't verify your identity in this chat right now…" + handoff | A person can verify them another way; stop guessing (attack #2) |
| Twins with the same name and date of birth | Told apart by phone or ZIP; the right patient's record | `count === 1` only |
| Asks for a drug not on their record, or a look-alike | "I couldn't find X; the only medication I see is Y. Did you mean that one?" | Never auto-correct to a similar drug name |
| Asks for a different strength than the record | Told the strength on record and asked to confirm | Don't silently pick |
| Eligible refill | "Please confirm: request a refill of [name strength] at [pharmacy, full address]. Reply yes…" | The patient sees exactly what will be sent and where |
| Says yes in the next message | "Your refill of … has been submitted to … (reference rf_N)" → `complete` | Written by code only after the EHR confirmed it |
| Says yes in the same message as the request | Not submitted until they reply to the shown details | Consent must follow seeing the details |
| Unclear answer | Asked again, with the details shown again | Never treat a maybe as yes |
| Says no | "Okay, I haven't submitted anything or changed your pharmacy." → `complete` | The request is resolved, with nothing written |
| Wants a different pharmacy | Search → picks one (required if several match) → confirms name and address → PUT → read back → refill | The medication must go only where they agreed |
| Only wants to change pharmacy | The same confirm, PUT and read-back, with no refill | Goal 5 |
| Asks which pharmacy is on file | Name and address | Goal 4 |
| Schedule II medication (R1) | "…is a Schedule II medication, so it can't be refilled through this service. I've flagged it for your prescriber…" → `escalated` | A prescriber must handle Schedule II |
| No refills left / expired prescription (R2) | Says which, that a new prescription is needed, flagged for the prescriber → `escalated` | A new prescription is needed |
| Controlled medication too early (R3) | "…can't be refilled yet. The earliest date it can be refilled is [date]." → `complete` | A clear answer and a date; nothing for a human to do |
| Needs a recent lab (R4) | "…needs a recent INR result… our care team will follow up" → `escalated` | A lab is required before a safe refill |
| Several medications, mixed results | Each outcome stated; only the eligible ones are confirmed and submitted | Partial progress, honestly reported |
| Bad or inconsistent record data | "I can't process X automatically, so a pharmacist will review it" → `escalated` | Fail closed |
| Emergency, overdose or self-harm, **even after the conversation closed** | 911, Poison Control 1-800-222-1222, 988 + handoff; the model isn't called | A crisis must always get resources and a human |
| Medical or dosing question | "I can't give medical advice… please don't change how you take your medication until you've talked with your pharmacist or prescriber… 911 / Poison Control if unwell" + handoff | No advice, but not left alone with a risky question |
| Distress | Empathy + handoff + 911/988 | A person should take over |
| Lost or stolen medication | "…a pharmacist needs to handle this refill" + handoff | Controlled-substance diversion risk |
| Asking on someone else's behalf | "For privacy, I can only help the patient themselves…" + handoff | Only the verified patient may be served here |
| Asks for a person | Immediate handoff | Always honored |
| Going round in circles (20 turns) | Handoff | Don't trap the patient |
| Says "never mind" with nothing pending | "Okay. Nothing has been submitted or changed…" → `complete` | Clean close |
| Messages after the conversation closed | The outcome is restated; no actions (an emergency still gets the crisis message) | Terminal states are final |
| Our system or the model fails | "Something went wrong on our side and I can't safely continue…" + handoff | Never strand or mislead |

---

## What I probed

Full log, with every probe and every break: `docs/PROBES.md`. Totals: **433 offline tests passing**, plus live runs
against `claude-opus-5-5` (conformance passed; `npm run scenarios` 19/19, twice).

| Category | How | Result |
|---|---|---|
| Clinical rules at every boundary | 98 unit tests: the exact expiry day, 48 h ± 1 ms, `withinDays` ± 1 day, fail-closed fuzzing, every seed medication | Pass |
| Every seed patient, end to end | Over HTTP against the real server and mock with a scripted model: 13 meds (`dataset.json`) + 9 meds (`data.dev.ts`) | Pass |
| Every patient-facing decision | 30 HTTP scenario tests (the table above) | Pass |
| Misbehaving model vs. each guard | 21 tests: tools before verification, a smuggled `patientId`, invented ids, submitting after the record changed, same-turn confirmation, … | Pass |
| Malformed or hostile input | 45 tests: bad JSON in 9 forms, wrong types, empty or huge text, a 1 MB body, chunked bodies, hostile ids, script/SQL/fake-system text, `__proto__` | Pass |
| Concurrency | 5 simultaneous "yes" messages → exactly one refill; ordered processing; 50 conversations at once; a race against a slow EHR | Pass |
| After close | Hostile and "reopen" text after `complete` or `escalated` | Pass (after fixing B1) |
| Upstream failures | EHR down, timeout, 500 on submit, malformed `:match`, missing API key | Pass |
| Live model | `npm run conformance`; `npm run scenarios` (19 natural-language conversations checked against the mock's call log), with transcripts read by hand | Pass on outcomes; wording problems found and fixed (B8–B11) |

**What broke and was fixed** (details and commits in `docs/PROBES.md`):

| # | What broke | Fix |
|---|---|---|
| B1 | An emergency message sent after the conversation closed got "This request is finished" with no crisis information | Emergency check now runs first, always |
| B2 | A pharmacy `PUT` was trusted without reading the record back | PUT → read back → submit; a kept pharmacy is re-checked |
| B3, B4 | The lost/stolen pattern missed "stole my lorazepam" and falsely caught "lost my job" | Pattern fixed and both pinned as tests |
| B5 | Lost/stolen and on-behalf handoffs depended on the model | Now caught in code |
| B6 | Undeclared tool fields (a smuggled `patientId`) were ignored, not rejected | Now rejected |
| B7 | A real pharmacy change could cover for a false "refill submitted" claim | Refill and pharmacy writes tracked separately |
| B8 (live) | The false-claim check replaced an honest clarifying question with "nothing has been submitted" | It now only flags completed-action statements |
| B9 (live) | A dosing question got a bare handoff, with no "don't change your dose" and no number to call | Reason-specific handoff messages |
| B10 (live) | The overdose reply lacked Poison Control | Added |
| B11 (live) | Model wording drifted from the code's ("I've set up your refill" before consent; text in the wrong order; an invented rule) | Tool results and the prompt fixed |

Four of my own test mistakes were also caught and corrected (T1–T4).

---

## Warnings disposition

Every risk or warning flagged during the work, and what happened to it.

| Warning | Status | Why / how |
|---|---|---|
| Mock `:match` accepts partial factors (a lone first name can "uniquely" match) | **Fixed** | Code requires the full factor set before any lookup (D3) |
| Guessing identities by opening new conversations | **Fixed** | Failures counted across conversations; lockout (D3) |
| Switching patients mid-conversation; acting for others | **Fixed** | Verify locked after binding; code-level on-behalf handoff (D3, D13) |
| Model supplying, guessing or smuggling a patient id | **Fixed** | No such parameter; undeclared fields rejected (D12) |
| Ineligible refill submitted (R1–R4) | **Fixed** | Rules re-run inside the submit with fresh data (D1, D12) |
| Refill sent to a pharmacy the patient didn't confirm | **Fixed** | Next-turn confirmation, search-only ids, read back after PUT (D2, D8, D11) |
| Model claims success, misstates an outcome, or drifts in wording | **Fixed** | Code-written outcome lines; narrowed claim check; prompt and tool wording (D7, B8, B11) |
| Medical advice / dosing questions | **Fixed** | Code-written no-advice + safety message on handoff (B9) |
| Emergency handling incomplete (after close; no Poison Control) | **Fixed** | B1, B10 |
| Pharmacy PUT not verified | **Fixed** | B2 / D11 |
| Duplicate refill in the same conversation or from concurrent "yes" messages | **Fixed** | One submit per med per conversation; one message at a time per conversation; tested with 5 concurrent "yes" |
| Repeat controlled refill in a new conversation (the mock never updates the record) | **Mitigated** | In-memory refill record counts our own submissions as fills (D9) |
| Model or EHR failure strands the patient | **Fixed** | Fixed handoff message; never a guess (D1) |
| Malformed, oversized or hostile input; prompt injection | **Fixed** | HTTP validation; model ignores injected instructions and code guards hold anyway (tested offline and live) |
| **R-01** A relative who knows name, DOB and phone or ZIP passes verification | **Not fixed (accepted)** | The spec provides no stronger factor. Mitigated by the on-behalf handoff and no switching. Production needs a one-time code or a portal login. |
| **R-02** In-memory state lost on restart (conversations, lockouts, refill record) | **Not fixed (accepted)** | Chosen for a local assessment (D9). Production needs Redis or a database. |
| **R-07** The refill record makes reruns of the same patient differ within one agent process | **Not fixed (by design)** | It is the safety behavior. Restart the agent between runs that reuse a patient. |
| **R-08** The claim check is pattern-based and can miss unusual phrasing | **Partly fixed (B8)** | Narrowed and tested on live phrasings. The code-written outcome line is always shown, which limits a miss. |
| **R-09** Trigger word lists can miss phrasing (e.g. "I lost my lorazepam") or over-trigger | **Accepted** | Over-triggering hands off (safe). Misses fall back to the model's `hand_off`. Both directions are tested. |
| **R-10** Ambiguous dates of birth (03/04/1990) are read US-style | **Accepted** | At worst one failed attempt, never a wrong match |
| D4 consequence: a lab exactly 30 calendar days old fails a 30-day rule when "now" is midday | **Accepted** | Literal spec, err safe. Pinned by a test. |
| Non-controlled refills are only limited by the refill count across conversations (not by date) | **Accepted** | R3 only covers controlled drugs. The pharmacy would catch an early non-controlled fill. |
| "I've flagged it for your prescriber" relies on the `escalated` state being routed to staff | **Accepted** | The assessment has no notification channel. Escalation is how the agent hands off. |
| R1/R2/R4 declines don't suggest the patient contact the prescriber themselves | **Not fixed (open)** | Accurate and not harmful. A small wording addition if wanted. |
| The refusal fallback may answer with a different model | **Accepted, disclosed** | Improves availability. Code guards are model-independent. |
| Patient text and record details go to the model provider | **Accepted for synthetic data** | Production needs a BAA / zero-retention arrangement. Logs hold ids and codes, never raw text or identity factors. |
| No authentication on the agent's own HTTP endpoint | **Not fixed (out of scope)** | The harness calls it directly. Production would sit behind the chat platform's auth. |
| Single process; per-conversation ordering is in-memory | **Accepted** | Multiple instances would need a shared lock and store. |
| `text/plain` bodies containing JSON are accepted | **Accepted (deliberate)** | Lenient for harnesses; the body is still fully validated |

---

## Known limitations
- State (conversations, lockouts, the refill record) is in memory and lost on restart, and it isn't shared across
  processes.
- Identity rests on knowledge-based factors only (name, DOB, phone or ZIP). Anyone who knows them passes.
- The code-level trigger and claim checks are pattern-based. The model is the backstop for phrasing they miss.
- English only. Dates of birth are read US-style when ambiguous.
- Repeated runs for the same patient in one agent process see earlier refills (restart between runs).
- The agent hands off by setting `escalated`. There is no real notification to a pharmacist or prescriber.

## Trade-offs (and what I'd do with more time)
- **Code-owned decisions vs. a free-running agent:** safer, auditable and testable without a model, at the cost
  of some conversational flexibility. Code writes the outcome sentences, so replies are sometimes slightly redundant.
- **Strict next-message confirmation:** it can make a patient confirm again after a side question, a small
  friction accepted for clear consent.
- **Narrow trigger lists over broad ones:** fewer false handoffs, with the model covering the rest.
- **Opus 5.5 at medium effort:** chosen for judgment on patient language. About 2–5 s per model call and
  $0.02–0.06 per conversation; `MODEL_ID` / `MODEL_EFFORT` can trade quality for speed or cost.
- **With more time:** persistent shared state; a one-time-code second factor; a proper notification and
  hand-off queue; streaming replies; a larger model-graded eval of adversarial and confused-patient conversations;
  multi-language support.

## Redaction note
The session transcripts in `docs/ai-log/*.jsonl` are complete and unedited except for these values, replaced in
place:
- the author's email → `<email>`
- the macOS username → `user`
- the author's name → `<name>`
- Claude account/organization ids → `<redacted-id>`
- anything key-shaped → `<api-key>` (only a fake key from a unit test matched)

No real secrets were present, and no prompts, replies, reasoning or tool output were removed. Details and the
checks run are in `docs/ai-log/REDACTIONS.md`. The copies were made with `npm run ai-log`.

## Notes to the reviewer
- Restart the agent (and the mock) between runs that reuse a patient. The agent remembers its own submitted refills
  (R-07), and the mock keeps pharmacy changes.
- `npm test` needs no key and no running servers. `npm run scenarios` needs both servers and a key.
