# Submission

## How to run
```
npm install
npm run mock      # EHR + pharmacy
npm run agent     # my agent
npm run conformance
npm test          # 420 offline tests (no API key, no running servers needed)
npm run chat      # interactive manual testing against the running agent
npm run scenarios # 19 live scripted conversations against the running agent + mock; checks the mock's call log
```
- Anything non-obvious: `npm test` runs all 289 unit and end-to-end tests (no model calls, no API key needed). `.env.example` lists every variable. The agent reads `.env` if present; real environment variables take precedence.

## Running my agent (so Artera can run it to evaluate)
- Exact command to start the agent: `npm run agent`
- Environment variables it needs (names only — do NOT paste secret values): `ANTHROPIC_API_KEY` (required); optional with defaults: `MODEL_ID` (claude-opus-5-5), `MODEL_EFFORT` (medium), `AGENT_PORT` (5050), `EHR_BASE_URL` / `PHARMACY_BASE_URL` (http://localhost:4010), `EHR_API_KEY` / `PHARMACY_API_KEY` (mock defaults), `UPSTREAM_TIMEOUT_MS` (8000), `MODEL_TIMEOUT_MS` (60000)
- Model provider + model id + version: Anthropic, `claude-opus-5-5` (Claude Opus 5.5), via `@anthropic-ai/sdk` 1.12.0
- Any settings (temperature, etc.): effort `medium`, adaptive thinking (always on for this model), max_tokens 8000, server-side refusal fallback on, prompt caching on. No temperature (not accepted by this model).

## Key design decisions
Full reasoning is in `docs/DECISIONS.md` (D1–D13), risks in `docs/RISKS.md`, tests in `docs/TESTING.md`.

- **The model talks; code enforces.** Claude (`claude-opus-5-5`) writes the replies and chooses among 10 tools.
  Code owns identity, the clinical rules, every write, the conversation state, and the official status lines the
  patient sees. No tool takes a patient id, and code rejects any field a tool doesn't declare.
- Authentication approach: `:match` is called only with first and last name, date of birth (normalized), and phone
  last 4 and/or ZIP. A patient is bound only when `count === 1`. No-match and ambiguous replies are identical and
  never say which detail was wrong. 3 failures per conversation, or 5 across conversations in 30 minutes, hand off.
  The conversation can't switch patients after verifying, and requests on someone else's behalf go to a human.
- How I enforce the clinical rules: R1–R4 are one pure, fail-closed function of (medication, labs, `/ehr/time`),
  tested at every boundary. They run when a request is prepared **and again inside the submit**, using fresh EHR
  data and counting refills this agent already submitted. R1/R2/R4 and bad data → `escalated`; R3 → `complete`
  with the earliest refill date.
- Writes are two-step: code shows the exact medication, strength, pharmacy name and address, and only the patient's
  very next message can confirm. A pharmacy change is PUT, **read back**, and only then is the refill submitted.
- Safety nets in code: emergency or self-harm language (911/988), asking for a person, lost or stolen medication,
  and on-behalf requests hand off before the model runs. Model refusals, errors or runaway loops, and EHR failures
  or malformed responses hand off with a fixed message. A model reply claiming a write that didn't happen is
  replaced.
- Known limitations: state is in memory (lost on restart); the trigger word lists can miss phrasing (the model's
  `hand_off` is the backstop); a patient's relative who knows name, date of birth and phone or ZIP passes
  verification; ambiguous dates like 03/04 are read US-style.
- Trade-offs / what I'd do with more time: persistent state (Redis/DB) for conversations, the failure counter and
  the refill record; a stronger second factor; a model-graded eval set of adversarial conversations; streaming replies.

## Notes to the reviewer
- The agent remembers its own submitted refills for the life of the process, because the mock's `POST /refills` doesn't update the record. Reusing the same patient for several runs without restarting the agent will show that, e.g. a second controlled refill is "too early" (see `docs/RISKS.md` R-07). Restart the agent between runs that reuse a patient.
