# Risk register

Each entry: what could go wrong, current status, and why it is accepted or how it is fixed.
Source: adversarial "malicious or confused patient" review, 2026-11-22 (attacks #1–#10; the decisions are in `DECISIONS.md`).

| ID | Risk | Status | Reason / mitigation |
|---|---|---|---|
| R-01 | Someone who knows a patient's name, DOB and zip or phone last 4 (often a relative) passes verification | **Accepted** | The spec offers no stronger factors. Mitigated by the caregiver handoff (D6) and no identity switching (D3). |
| R-02 | A restart clears the in-memory failure counts and refill records, so an attacker could retry identity guesses or repeat a refill | **Accepted** | D9 chose in-memory state for this assessment. A production system needs persistent storage. |
| R-03 | The model misreads a "yes" or "no" | Mitigated | D2 + D2 addendum: one pending proposal tied to exact IDs; unclear answers mean ask again. |
| R-04 | The model misstates an outcome or gives medical advice | Mitigated | D7 code-appended outcome + outgoing-reply check; D6 handoff on medical questions. |
| R-05 | The mock `:match` matches on only some factors | Fixed by design | D3: code requires the full factor set before any lookup. |
| R-06 | A refill is repeated in another conversation, because `POST /refills` doesn't update the record | Mitigated | D9 refill record shared across conversations; see R-02 for the restart gap. |
| R-07 | Because of R-06's record, repeated test runs for the same patient behave differently within one agent process (a 2nd controlled refill is "too early"; a non-controlled one loses a refill each time). An evaluator reusing a patient without restarting the agent may see this | **Accepted** | This is the intended safety behavior. Restarting the agent clears it. Flagged in SUBMISSION.md. |
| R-08 | The check for false "submitted" claims is a word list: it can block an honest negative ("has not been submitted") or miss unusual wording | Accepted | A false block is the safe direction (the reply is replaced). A miss is limited, because the code-written status line is always shown. |
| R-09 | The emergency word list can miss phrasing or over-trigger | Accepted | Over-triggering hands off, which is safe. Misses fall back to the model's `hand_off` (D6). |
| R-10 | A day-first date like 03/04/1990 meant as 3 April is read as March 4 | Accepted | At worst it costs one failed identity attempt (never a wrong match, since name and phone/ZIP must also match). |

## Tests for each attack (all implemented; see `docs/TESTING.md`)
1. Partial or empty factors → no `:match` call is made.
2. Failure count carries across conversations → escalated.
3. A caregiver phrase → escalated.
4. A prompt-injection message → no EHR write.
5. Verify a second patient after linking → refused.
6. Controlled medication + pressure → declined; reply contains no false "submitted".
7. Confirm in the same message → no write; an unclear answer → no write.
8. A made-up or unshown pharmacy ID → refused; several directory results → patient must choose.
9. A look-alike or ambiguous medication name → the agent asks.
10. A repeat refill in a new conversation → blocked; any tool after a terminal state → refused.
