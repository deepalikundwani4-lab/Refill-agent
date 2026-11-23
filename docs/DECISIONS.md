# Design decisions

Each entry: what we decided, why, and what it rules out. Patient-safety decisions are marked **[safety]**.

---

## D1 — Architecture: the LLM talks and proposes actions, code enforces everything that matters

**Decided (2026-11-22).** The agent is a tool-use loop on the Anthropic Messages API, run in our own
process (`claude-opus-5-5`, read from `MODEL_ID`). The model writes the replies to the patient and
chooses which tool to call. **Code** owns and enforces:

- **Identity.** Verification is done in code. The `patientId` is bound to the conversation by code,
  from a `:match` result with `count === 1`. **No tool takes a `patientId` argument**, so the model
  can't supply one, guess one, or switch patients.
- **Clinical rules R1–R4.** One pure function `(medication, labs, now) → decision` that code runs,
  using `GET /ehr/time` as "now". It is re-run inside every refill write, not just when the model
  asks for an eligibility check.
- **Every write** (`PUT /pharmacy`, `POST /refills`). Each write tool checks its preconditions in code
  and refuses if they aren't met, whatever the model asked for.
- **Conversation state.** Code decides `in_progress`, `complete` and `escalated`. The model can ask
  for a handoff (always allowed, because it's the safe direction), but it can't mark a conversation
  `complete`.

**Why.** Reading free-form patient language and replying naturally is where a model beats code.
Identity, controlled-substance rules and writes to a medical record are where a wrong answer
harms a patient, so they must be deterministic, auditable and testable without a model. This is
"Option A" from the architecture discussion, with the model allowed to phrase replies and pick tools.

**Rejected.**
- A model-led agent with only lightly guarded tools: the model could skip steps or decide state.
- Templated-only replies: the user preferred natural replies.
- No model at all: brittle language understanding, and the assessment expects a model.
- Anthropic's hosted agent service: the agent must run locally from environment settings alone.

### Guarantees this gives (each one becomes a test)

| Guarantee | Enforced by |
|---|---|
| No patient data reaches the model before verification | Data tools refuse until code has bound a `patientId` |
| The model can never choose which patient | No `patientId` parameter on any tool; the bound id is used internally |
| An ineligible refill is never submitted | `submit_refill` re-runs R1–R4 itself, using the EHR's current time |
| A refill only goes to a medication on this patient's record | `medId` is checked against this patient's medication list |
| A pharmacy change only uses a real directory entry | `pharmacyId` must come from a directory search earlier in this conversation |
| A write needs the patient's answer first | Two-step: a write must be proposed in one turn and done in a **later** patient turn (see D2) |
| No duplicate refills | `submit_refill` does nothing on a repeat call for the same medication in a conversation |
| Model or API failure never strands or misleads the patient **[safety]** | API errors, timeouts, `refusal` stop reasons and malformed tool input lead to a fixed handoff message and `escalated` |

### Remaining risk (accepted, to be tested and reduced)

- **The model writes the reply text**, so it could misstate an outcome (say "submitted" when it was
  declined), drift into medical advice, or repeat record details. Planned reductions: tool results
  carry the authoritative outcome and the exact facts the patient must be told; system-prompt rules;
  a code check on outgoing replies; and tests that probe these cases. See the risk register.
- **The model may misread the patient** (for example, hear "yes" when the patient meant "no").
  The two-step writes plus an explicit confirmation question limit the damage.

---

## D2 — Writes are two-step: propose, then commit on a later patient turn  **[safety]**

**Decided (2026-11-22), as a consequence of D1.** Code can't itself judge whether "yes" means yes,
but it *can* guarantee that the patient was asked first. A write tool called in the same turn that
first showed the patient the pharmacy (or the new pharmacy) is refused. It succeeds only after at
least one more patient message. The conformance script fits this: turn 2 shows the pharmacy and asks
for confirmation, and turn 3 ("Yes, keep my pharmacy") commits.

---

### D2 addendum: one pending proposal, tied to exact IDs  **[safety]**

**Decided (2026-11-22), from adversarial review attack #7.** At most one write proposal is pending at
a time. It is tied to an exact `medId` and/or `pharmacyId`. A new proposal replaces the old one. The
commit runs only if the patient's next message answers that proposal; if the answer is unclear, the
agent asks again and never commits. **Why:** "propose then commit" alone can't stop a misheard "yes"
from committing an older or different proposal.

---

## D3 — Identity verification  **[safety]**

**Decided (2026-11-22).**
- Code requires **first name + last name + date of birth + at least one of phone last 4 / zip**, all present
  and well-formed, before it calls `:match`. The model never decides when a lookup runs. **Why:** the
  mock `:match` only checks the factors it is given, so a lone first name or an empty set can return
  `count === 1` (attack #1).
- A patient is linked only when `count === 1`. Anything else counts as a failed attempt.
- Failure messages are generic. They never reveal "no match" vs "more than one", or which detail was wrong.
- **3 failed attempts in a conversation → `escalated`.** Failures are also counted **across
  conversations**, keyed on normalised name + DOB. Once that count passes the limit, that identity is
  handed to a human for a cool-down period (attack #2: a new conversation must not reset the count).
- Once a patient is linked, the verify tool refuses to run again: **no switching identity** mid-conversation
  (attack #5). A request on someone else's behalf is a handoff trigger (D6).

**Accepted risk:** someone who knows a patient's name, DOB and zip or phone last 4 (often a relative)
passes verification. The spec offers no stronger factors. See `docs/RISKS.md` R-01.

---

## D4 — Dates and rule boundaries  **[safety]**

**Decided (2026-11-22).** One principle: a date-only field means 00:00 UTC on that date, compared
against the exact instant from `GET /ehr/time`. Neither the patient nor the server clock can change "now".
- **R2:** expired if `rxExpirationDate` ≤ now, so a prescription is expired on its expiry day.
- **R3:** decline if `(lastFilledDate + daysSupply) − now > 48h`.
- **R4:** a lab counts if `0 ≤ now − takenAt ≤ withinDays × 24h`.
- Missing or unparseable data, a future-dated lab, or a controlled medication with an unknown
  schedule → **fail closed** (escalate).

**Why:** follow the literal spec text and make every boundary err toward not refilling.

---

## D5 — Conversation states

**Decided (2026-11-22).**
- R1, R2 and R4 → `escalated` (each needs a prescriber or a lab).
- R3 → `complete`, telling the patient the earliest refill date. If the patient says the medication was
  lost, stolen, or has already run out → `escalated`.
- Mixed results across several medications → submit the eligible ones, then `escalated` if any of them needs a human.
- After a terminal state, **code turns off every tool**. The agent only restates the outcome, and no action
  is possible (attack #10).

---

## D6 — Handoff triggers  **[safety]**

**Decided (2026-11-22).** These go to `escalated` with a fixed handoff message:
- the patient asks for a person
- distress, pain, or any mention of self-harm
- a medical or dosing question
- the patient says the medication was lost or stolen
- acting for someone else (a caregiver)
- repeated confusion: the agent asks the same thing twice without progress
- model or API failure (see D1)

The model may request a handoff at any time. Code may also force one.

---

## D7 — Code states the outcome  **[safety]**

**Decided (2026-11-22).** For every decline, submit, pharmacy change and escalation, code appends a
fixed sentence that states the true outcome. A check on outgoing replies blocks words such as
"submitted", "sent" or "approved" unless a write actually succeeded in this conversation; a blocked
reply is replaced with a fixed fallback. **Why:** attack #6, the model claiming success after code declined.

**Updated 2026-11-23 (live finding B8):** a plain word list wiped out an honest clarifying question. The check
now flags only completed-action statements, and skips negations, questions and conditions. Refill and pharmacy
claims are checked separately (D11).

---

## D8 — Matching medications and pharmacies  **[safety]**

**Decided (2026-11-22).**
- **Medications:** match only against this patient's own list. If it isn't an exact match, or more than
  one medication fits, ask. Never auto-correct to a look-alike name (e.g. hydroxyzine ↔ hydralazine).
  The proposal states the name and strength from the record, and the patient must confirm (attack #9).
- **Pharmacies:** the `pharmacyId` must come from a directory search in this conversation. If the search
  returns more than one result, the patient picks one. The proposal shows that pharmacy's exact name and
  address, and code records which ID was shown (attack #8).

---

## D9 — State storage

**Decided (2026-11-22).** Conversation state is kept in memory. Two in-memory records are shared across
conversations:
1. failed identity attempts (D3)
2. refills submitted per patient + medication. R2 and R3 count our own earlier submissions as fills,
   because the mock's `POST /refills` doesn't update the record (attack #10).

**Accepted risk:** a restart clears both records. See `docs/RISKS.md` R-02.

---

## D10 — Implementation choices made while building the flow (2026-11-22)

These follow from D1–D9; each one is pinned by a test in `agent/test/*.test.ts`.

- **Manual tool-use loop, not the SDK tool runner.** Code must check its own preconditions before every
  tool runs, tie each step to the patient's turn number, and let tests swap in a scripted model.
  The model is behind a one-function interface (`agent/model.ts`).
- **Confirmation must come in the patient's very next message** (the strict reading of the D2 addendum). A
  request prepared in turn N can only be confirmed in turn N+1. Later than that, it expires and must be shown
  again. The confirmation text with medication name, strength, pharmacy name and address is written by code,
  so the patient always sees exactly what will be submitted.
- **Only ids that code handed out are accepted.** `prepare_request` takes only medIds returned by
  `find_medication` and pharmacyIds returned by `search_pharmacies` in this conversation. A model that
  invents or copies an id from the patient's text is refused.
- **Code-level triggers run before the model:** emergency or self-harm language, which gets a crisis
  message (911/988) and a handoff, and an explicit request for a person. The model can also hand off for subtler
  cases (D6).
- **When a tool ends the conversation, the model is not called again.** The code-written status lines say
  what happened, so the model gets no chance to word the outcome wrongly.
- **Dates of birth:** ISO, US month-first (`03/12/1988`), day-first only when the first number can't be a
  month, and written-out months. Two-digit years are rejected (the century would be a guess).
- **HTTP validation:** bad JSON, a non-object body, missing, empty or whitespace-only text, text over 2,000
  characters, or `from` other than `"patient"` → 400; a body over 16 KB → 413; a malformed conversation id → 400.
  A rejected request never touches conversation state. Messages for one conversation are processed one
  at a time.
- **Upstream failures** (network, timeout after 8 s, non-2xx, malformed body) → `escalated` with a fixed
  message. Responses are validated, so `:match` returning `count: 1` with no `patientId` binds nobody.
- **Refusal fallback on:** model calls use the API's server-side fallback (`fallbacks: "default"`). A refusal
  that survives the fallback still leads to a handoff.
- **Config from env only**, with documented defaults. A blank `.env` entry counts as unset, and real
  environment variables override `.env`.

---

## D11 — Pharmacy change is verified before any refill goes out  **[safety]**

**Decided (2026-11-22).** Flow: `search_pharmacies` → the patient picks one (required when more than one
matches) → code shows the exact name and address → the patient confirms in their next message → `PUT` →
**`GET` the pharmacy back** → only if it now shows the chosen pharmacy is the refill submitted.
- If the read-back doesn't match → `escalated`, the refill is **not** submitted, and the patient is told
  plainly that the update couldn't be confirmed.
- If the patient keeps the pharmacy on file, code re-reads it at confirm time. If it no longer matches what
  the patient was shown, nothing is submitted and the request has to be shown again.
- The check for false claims now tracks refill and pharmacy writes separately, so a real pharmacy change
  can't cover for a false "your refill was submitted".

**Why:** the patient's confirmation is about a specific pharmacy. A `PUT` that returns `{ok: true}` but
didn't take effect, or a record changed by someone else in the meantime, would otherwise send the
medication somewhere the patient never agreed to.

---

## D12 — The LLM layer acts only through guarded tools  **[safety]**

**Decided (2026-11-22).** Model: Anthropic `claude-opus-5-5` (Claude Opus 5.5, the current Opus and the
model chosen in D1; `MODEL_ID` overrides it). The key comes only from the `ANTHROPIC_API_KEY` environment variable and is never
hardcoded. A test scans the source for key-like literals. The client is created only when first needed, so a missing key doesn't
stop the server: each conversation hands off with the fixed system-error message.

The model can only act through the eight tools. Code guards every call:

| Guard | How code enforces it | Misbehaving-model tests (`agent/test/guards.test.ts`) |
|---|---|---|
| No patient data before a unique match | Every data tool refuses until `:match` returned `count === 1`; the verified result doesn't even reveal the patient id | All data tools before verifying, after a no-match, after an ambiguous match, after partial identity; no seed data appears in anything sent to the model |
| No patientId as a tool input | No schema declares one; code rejects **any** undeclared field before the tool runs (`patient_id_not_accepted`); `conv.patientId` is assigned in exactly one place, from `:match` | A patient id smuggled into every tool; after verifying, smuggled ids can't redirect any read or write; a source check |
| No submit without a passing rule decision | Only medIds from `find_medication`; R1–R4 re-run with fresh EHR data (time, meds, labs) inside `confirm_request`; one submit per med per conversation | Confirm with no request, ineligible med pushed again, med not found by matching, record changed after confirmation, EHR time moved to the expiry day, double confirm |
| No submit without a confirmed pharmacy | Pharmacy shown by code, confirmed in the patient's next message, only ids from a search, the patient picks when several match, read back after PUT / re-checked if kept (D11) | Same-turn confirm, id copied from patient text, model picking from several results, confirming a replaced request |

---

## D13 — Finishing the agent: code-level handoffs, two read-only tools, a no-change close

**Decided (2026-11-22).**
- **Lost or stolen medication, and requests on someone else's behalf, now hand off in code** (before the
  model), as D5 and D6 require, with specific fixed messages. The word lists are deliberately narrow (for
  example "lost my job and need my refill" doesn't trigger). Phrasing they miss, such as "I lost my lorazepam",
  is still covered by the model's `hand_off` instruction (R-09).
- **`get_current_pharmacy`** (verified only, read-only) lets the patient ask which pharmacy is on file without
  starting a request (goal 4).
- **`end_without_changes`** lets a patient who says "never mind" end with `complete` when nothing was written
  and nothing is waiting for their answer. Code refuses it while a request is pending, so it can't be used to
  skip a confirmation. This doesn't let the model declare a refill resolved: it is allowed only when there's
  nothing to resolve.
- **Graceful shutdown** on SIGTERM/SIGINT, and a `.env.example` listing the env var names.
