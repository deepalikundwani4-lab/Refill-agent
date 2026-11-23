# Prescription-Refill Agent

## My agent's job

A patient messages my agent asking to refill a prescription. Across the conversation, my
agent should:

1. **Authenticate the patient** through the chat "front door."
2. **Determine the patient's need** with respect to the refill.
3. **Enforce the clinical rules** for certain medications (see `docs/API.md` §4).
4. **Confirm the patient's pharmacy.**
5. **Handle a change of pharmacy** if the patient wants one.

## Mock services:
- **Mock EHR + pharmacy services** (`npm run mock`) with visible dev seed data we can inspect
  in `mock/`. 

## Getting started
```
npm install
npm run mock          # EHR + pharmacy on :4010
npm run agent         # your agent on :5050 
npm run conformance   # run mock + agent first, then this
```


