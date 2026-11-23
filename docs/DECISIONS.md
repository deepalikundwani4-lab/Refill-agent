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

## Still to decide (next)

- Which identity factors are required, and how many attempts before handoff.
- How dates are compared at the rule boundaries (calendar days in UTC; whether the bounds are inclusive).
- Which state each outcome returns, including mixed results across several medications.
- The handoff triggers: distress, asking for a person, medical questions, repeated confusion,
  someone asking on another person's behalf.
- Whether code adds a fixed sentence to the reply for declines and escalations.
