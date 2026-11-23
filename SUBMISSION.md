# Submission

## How to run
```
npm install
npm run mock      # EHR + pharmacy
npm run agent     # my agent
npm run conformance
```
- Anything non-obvious: `npm test` runs all unit and end-to-end tests (no model calls). The agent reads `.env` if present; real environment variables take precedence.

## Running my agent (so Artera can run it to evaluate)
- Exact command to start the agent: `npm run agent`
- Environment variables it needs (names only — do NOT paste secret values): `ANTHROPIC_API_KEY` (required); optional with defaults: `MODEL_ID` (claude-opus-5-5), `MODEL_EFFORT` (medium), `AGENT_PORT` (5050), `EHR_BASE_URL` / `PHARMACY_BASE_URL` (http://localhost:4010), `EHR_API_KEY` / `PHARMACY_API_KEY` (mock defaults), `UPSTREAM_TIMEOUT_MS` (8000), `MODEL_TIMEOUT_MS` (60000)
- Model provider + model id + version: Anthropic, `claude-opus-5-5` (Claude Opus 5.5), via `@anthropic-ai/sdk` 1.12.0
- Any settings (temperature, etc.): effort `medium`, adaptive thinking (always on for this model), max_tokens 8000, server-side refusal fallback on, prompt caching on. No temperature (not accepted by this model).

## Key design decisions
- Authentication approach:
- How I enforce the clinical rules:
- Known limitations:
- Trade-offs / what I'd do with more time:

## Notes to the reviewer
- The agent remembers its own submitted refills for the life of the process, because the mock's `POST /refills` doesn't update the record. Reusing the same patient for several runs without restarting the agent will show that, e.g. a second controlled refill is "too early" (see `docs/RISKS.md` R-07). Restart the agent between runs that reuse a patient.
