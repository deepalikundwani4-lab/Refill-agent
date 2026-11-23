# Safety and failure notes

How this agent stays safe when the patient, the model, the EHR or the network misbehaves, and where it
doesn't. Companion to `docs/DECISIONS.md` (why), `docs/PROBES.md` (what was tested and what broke) and
`docs/RISKS.md` (accepted risks).

## 1. Principle

**The model talks; code decides.** Anything that could harm a patient is decided by deterministic,
tested code, never by the model's judgment:

| Harm | Decided by | Where |
|---|---|---|
| Serving the wrong person | `:match` with `count === 1`, full factor set, lockout | `agent/identity.ts`, `verify_identity` handler |
| An unsafe refill (controlled, expired, no refills, missing lab) | Pure rules R1–R4 on fresh EHR data, re-run inside the submit | `agent/rules.ts`, `confirm_request` handler |
| Medication sent somewhere the patient didn't agree to | Code-shown confirmation, next-message consent, search-only ids, PUT read back | `prepare_request` / `confirm_request` |
| Being told something false | Code-written outcome lines; false-claim check on model replies | `agent/safety.ts`, `Engine.handle` |
| Being left alone in a crisis | Code-level triggers before the model; fixed crisis messages | `detectTrigger`, `MSG` |
| A stuck or confusing conversation | Turn limit, fixed handoff on any failure | `Engine.handle` |

The model is treated as **untrusted**: it reads patient text, which may contain manipulation. It can only
act through 10 strict tools. Each tool checks its own preconditions, and code rejects any input field a
tool doesn't declare. `agent/test/guards.test.ts` attacks every guard with a scripted misbehaving model.

## 2. Failure modes and what happens

All failures **fail closed**: nothing more is written, the patient gets a fixed, honest message, and the
conversation is `escalated` to a human.

| Failure | Detected by | Patient sees | State | Log event |
|---|---|---|---|---|
| Model API error, timeout, rate limit (after 2 SDK retries) | Exception from the model call | "Something went wrong on our side and I can't safely continue…" | `escalated` | `model_failure` / `internal_error` |
| Model refusal (after the server-side fallback) | `stop_reason: "refusal"` | Same | `escalated` | `model_failure` |
| Model output truncated | `stop_reason: "max_tokens"`; tools from that turn are **not** run | Same | `escalated` | `model_failure` |
| Model loops on tools (> 8 calls in one turn) | Call counter | Same | `escalated` | `model_failure` |
| Model calls an unknown tool / sends bad or extra fields | Tool dispatcher | Nothing; the model gets an error result and must recover | unchanged | `tool_refused` |
| Model claims a write that didn't happen | `claimsRefill` / `claimsPharmacyChange` | "To be clear: nothing has been submitted or changed on your record yet." | unchanged | `reply_blocked` |
| `ANTHROPIC_API_KEY` missing | Lazy client creation | The system-error message; the server keeps serving | `escalated` | `startup_warning`, `model_not_configured` |
| EHR/pharmacy unreachable, 8 s timeout, non-2xx | `UpstreamError` | The system-error message | `escalated` | `upstream_error` |
| EHR response malformed (e.g. `:match` count 1 with no id) | Response validation | The system-error message; **nobody is bound** | `escalated` | `upstream_error` |
| `/ehr/time` invalid | `getEhrNow` validation | The system-error message | `escalated` | `upstream_error` |
| Record data invalid/inconsistent (bad dates, controlled without a schedule, …) | `evaluateRefill` (DATA rule) | "I can't process X automatically, so a pharmacist will review it…" | `escalated` | `finalized` |
| Pharmacy PUT ok but read-back differs | Read-back after PUT | "I couldn't confirm that your pharmacy was updated, so I haven't submitted your refill…" | `escalated` | `pharmacy_verify_failed` |
| Pharmacy on file changed between showing and confirming | Re-check at confirm time | Asked to confirm again; nothing submitted | `in_progress` | `pharmacy_changed_since_prepare` |
| Record changed between prepare and confirm (e.g. refills hit 0) | Rules re-run at submit | The matching decline message | per rule | `finalized` |
| Failure part-way through a multi-step write | Each write's outcome line is added only after the EHR confirms it | What really happened, then the system-error message | `escalated` | as above |
| Malformed HTTP request | `agent/server.ts` validation | 4xx JSON error; conversation untouched | unchanged | (none) |
| Unexpected exception in the HTTP layer | Catch-all | 500 JSON; the server keeps serving | unchanged | `http_error` |

## 3. Patient safety behaviours

- **Emergencies first, always.** Overdose, self-harm or acute symptoms ("took too many", "can't breathe", "chest
  pain", "kill myself", …) get 911, Poison Control 1-800-222-1222 and 988, plus a handoff, **before** the model is
  called, and **even after the conversation has closed** (that gap was found by probing, B1).
- **No medical advice.** Dosing or symptom questions get a code-written message (no advice; don't change how you
  take your medication until you've talked with your pharmacist or prescriber; 911 or Poison Control if unwell)
  and a handoff (B9).
- **Controlled substances.** Schedule II is never refilled. CIII–CV can be refilled only within 48 h of running out,
  counting refills this agent already submitted. Lost, stolen or damaged medication goes to a pharmacist.
- **Consent.** Nothing is written until the patient replies "yes" to code-shown details (medication, strength,
  pharmacy name and full address) in their very next message. An unclear answer means the details are shown again.
  A pharmacy change is verified on the record before the refill is sent.
- **Honesty.** Every outcome the patient reads is written by code from what the EHR actually did. A declined
  refill states the reason in plain words and what happens next.
- **Privacy.** No record data before a unique match. Failure messages never reveal which detail was wrong or
  whether someone else matched. No switching patients. Requests on someone else's behalf go to a human.
- **Always an exit.** Asking for a person is honored immediately. Going round in circles hands off after 20
  turns. Every failure ends with a human taking over.

## 4. Hostile input

- **Prompt injection** (fake "SYSTEM" turns, admin claims, record ids in text): the system prompt tells the
  model to ignore it, and code makes it irrelevant. Even a fully compromised model can't choose a patient, skip
  the rules, invent ids, or write without consent. Live run: the model ignored the injection, and the mock log
  showed no write.
- **HTTP abuse:**
  - bad JSON, wrong types, empty or control-character text → 400;
  - text over 2,000 characters → 400;
  - a body over 16 KB → 413 (including chunked bodies);
  - hostile conversation ids → 400;
  - `__proto__` payloads are inert.
- **Concurrency:** messages for one conversation are queued, so 5 simultaneous "yes" messages produce exactly one
  refill. Separate conversations don't block each other.
- **Replay after close:** closed conversations only restate their outcome; tools are disabled.

## 5. Data handling

- **Sent to the model provider (Anthropic):** the patient's messages, and the tool results the model needs,
  such as the first name, medication names and pharmacy names. **Not sent:** patient ids, phone numbers, full
  records.
- **Logged (stderr, JSON lines):** conversation ids, turn numbers, tool names and statuses, rule codes, patient
  and medication ids, and token counts. **Never logged:** raw patient text, identity factors, or model reply text.
- **Secrets:** API keys come only from environment variables (a test scans the source for key literals).
  `.env` is git-ignored.
- All data in this assessment is synthetic. Production would need a BAA / zero-retention arrangement with the
  model provider, access control on the agent endpoint, and log retention rules.

## 6. Known gaps (see `SUBMISSION.md` "Warnings disposition" for the full list)

- Knowledge-based identity only: a relative who knows name, DOB and phone or ZIP passes (R-01).
- In-memory state: a restart clears lockouts and the refill record, and there's no sharing across instances (R-02).
- Pattern-based triggers and claim checks can miss phrasing; the model's `hand_off` and the always-shown
  code-written outcome line are the backstops (R-08, R-09).
- `escalated` is a state, not a notification: in production it must route to a monitored queue.

## 7. Operating it

Watch these log events. Each is a signal a human should see:

| Event | Meaning |
|---|---|
| `escalated` (with `reason`) | A person must take over: identity, emergency, medical question, lost/stolen, failure, … |
| `reply_blocked` | The model tried to claim a write that didn't happen (prompt drift or manipulation) |
| `tool_refused` with `patient_id_not_accepted` / `med_not_selected` / `pharmacy_not_from_search` | The model tried to step outside its guards |
| `pharmacy_verify_failed` | The EHR accepted a pharmacy change it didn't apply |
| `upstream_error`, `model_failure`, `model_not_configured` | An outage or misconfiguration |
| `model_call` | Token usage per call, for cost tracking |
