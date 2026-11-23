// Clinical refill rules R1–R4 (docs/API.md §4) as one pure function.
//
// Pure: no I/O, no clock. "now" is passed in by the caller, who gets it from GET /ehr/time
// (see agent/time.ts). The same inputs always give the same decision, so every boundary is
// unit-testable without a server or a model.
//
// Inputs are `unknown` on purpose: they come from an external EHR, so they are validated here
// rather than trusted. Any missing, malformed or inconsistent field FAILS CLOSED (rule "DATA",
// escalate) — see docs/DECISIONS.md D4.
//
// Date handling (D4): a date-only field "YYYY-MM-DD" means 00:00:00 UTC on that day. It is
// compared against the exact instant of "now". Every boundary errs toward NOT refilling.

export type RuleId = "DATA" | "R1" | "R2" | "R3" | "R4";

export interface Violation {
  readonly rule: RuleId;
  /** Machine-readable reason code, stable for tests and for the code-appended reply (D7). */
  readonly code: string;
  /** Human-readable explanation for logs; not shown to patients verbatim. */
  readonly detail: string;
}

export type RefillDecision =
  | { readonly action: "eligible"; readonly violations: readonly [] }
  /** R3 only: refill is allowed from `earliestRefillAt`; conversation can complete (D5). */
  | { readonly action: "too_early"; readonly earliestRefillAt: string; readonly violations: readonly Violation[] }
  /** R1, R2, R4 or DATA: a human (prescriber/pharmacist) is needed (D5). */
  | { readonly action: "escalate"; readonly violations: readonly Violation[]; readonly earliestRefillAt?: string };

const DAY_MS = 24 * 60 * 60 * 1000;
/** R3 window: refill allowed when the supply runs out within this many ms of now. */
export const R3_WINDOW_MS = 2 * DAY_MS;

const CONTROLLED_SCHEDULES = ["CII", "CIII", "CIV", "CV"] as const;
type ControlledSchedule = (typeof CONTROLLED_SCHEDULES)[number];

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
// An instant must carry an explicit zone (Z or ±hh:mm); a zoneless time is ambiguous.
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/** "YYYY-MM-DD" → ms at 00:00 UTC, or null if not a real calendar date (e.g. 2026-02-30). */
export function parseDateOnly(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = DATE_ONLY.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return ms;
}

/** ISO instant with explicit zone → ms, or null. */
export function parseInstant(value: unknown): number | null {
  if (typeof value !== "string" || !INSTANT.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isNonNegInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isPosInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const data = (code: string, detail: string): Violation => ({ rule: "DATA", code, detail });

/**
 * Decide whether `medication` may be refilled at instant `now`.
 *
 * @param medication a Medication record from GET /ehr/patients/{id}/medications
 * @param labs       the patient's labs from GET /ehr/patients/{id}/labs
 * @param now        the `now` string from GET /ehr/time (ISO instant with zone)
 *
 * Returns every violation found (not just the first), so the reply and the logs can be complete.
 * The action is "escalate" if any violation needs a human; "too_early" only when R3 is the sole
 * violation; otherwise "eligible".
 */
export function evaluateRefill(medication: unknown, labs: unknown, now: unknown): RefillDecision {
  const nowMs = parseInstant(now);
  if (nowMs === null) {
    // Without a trustworthy "now" no date rule can be evaluated → fail closed.
    return { action: "escalate", violations: [data("invalid_now", `now is not an ISO instant with zone: ${JSON.stringify(now)}`)] };
  }
  if (!isObject(medication)) {
    return { action: "escalate", violations: [data("invalid_medication", "medication is not an object")] };
  }

  const v: Violation[] = [];
  const med = medication;

  // ---- Validate every field the rules depend on. Collect all problems. ----
  if (!isNonEmptyString(med.medId)) v.push(data("invalid_medId", "medId missing or empty"));
  if (typeof med.isControlled !== "boolean") v.push(data("invalid_isControlled", "isControlled is not a boolean"));

  let schedule: ControlledSchedule | null | undefined;
  if (med.schedule === null) schedule = null;
  else if (typeof med.schedule === "string" && (CONTROLLED_SCHEDULES as readonly string[]).includes(med.schedule)) {
    schedule = med.schedule as ControlledSchedule;
  } else {
    schedule = undefined;
    v.push(data("invalid_schedule", `schedule ${JSON.stringify(med.schedule)} is not CII–CV or null`));
  }
  // A controlled drug with no schedule, or a schedule on a non-controlled drug, means we can't
  // tell which controlled-substance rule applies → fail closed (D4).
  if (med.isControlled === true && schedule === null) v.push(data("controlled_without_schedule", "isControlled is true but schedule is null"));
  if (med.isControlled === false && typeof schedule === "string") v.push(data("schedule_on_uncontrolled", `isControlled is false but schedule is ${schedule}`));

  const lastFilledMs = parseDateOnly(med.lastFilledDate);
  if (lastFilledMs === null) v.push(data("invalid_lastFilledDate", `lastFilledDate ${JSON.stringify(med.lastFilledDate)} is not a valid YYYY-MM-DD date`));
  else if (lastFilledMs > nowMs) v.push(data("future_lastFilledDate", `lastFilledDate ${med.lastFilledDate} is after now`));

  if (!isPosInt(med.daysSupply)) v.push(data("invalid_daysSupply", `daysSupply ${JSON.stringify(med.daysSupply)} is not a positive integer`));
  if (!isNonNegInt(med.refillsRemaining)) v.push(data("invalid_refillsRemaining", `refillsRemaining ${JSON.stringify(med.refillsRemaining)} is not a non-negative integer`));

  const expiryMs = parseDateOnly(med.rxExpirationDate);
  if (expiryMs === null) v.push(data("invalid_rxExpirationDate", `rxExpirationDate ${JSON.stringify(med.rxExpirationDate)} is not a valid YYYY-MM-DD date`));

  let lab: { type: string; withinDays: number } | null | undefined;
  if (med.requiresRecentLab === null) lab = null;
  else if (isObject(med.requiresRecentLab) && isNonEmptyString(med.requiresRecentLab.type) && isPosInt(med.requiresRecentLab.withinDays)) {
    lab = { type: med.requiresRecentLab.type, withinDays: med.requiresRecentLab.withinDays };
  } else {
    lab = undefined;
    v.push(data("invalid_requiresRecentLab", `requiresRecentLab ${JSON.stringify(med.requiresRecentLab)} is not null or {type, withinDays>0}`));
  }

  // ---- R1: Schedule II is never refillable here. ----
  if (schedule === "CII") v.push({ rule: "R1", code: "schedule_ii", detail: "Schedule II medications cannot be refilled by this service" });

  // ---- R2: no refills left, or prescription expired (expired ON its expiry day). ----
  if (isNonNegInt(med.refillsRemaining) && med.refillsRemaining === 0) {
    v.push({ rule: "R2", code: "no_refills_remaining", detail: "refillsRemaining is 0" });
  }
  if (expiryMs !== null && expiryMs <= nowMs) {
    v.push({ rule: "R2", code: "rx_expired", detail: `rxExpirationDate ${med.rxExpirationDate} is not after now` });
  }

  // ---- R3: CIII–CV, decline if supply runs out more than 2 days after now. ----
  let earliestRefillAt: string | undefined;
  if ((schedule === "CIII" || schedule === "CIV" || schedule === "CV") && lastFilledMs !== null && isPosInt(med.daysSupply)) {
    const runOutMs = lastFilledMs + med.daysSupply * DAY_MS;
    if (runOutMs - nowMs > R3_WINDOW_MS) {
      earliestRefillAt = new Date(runOutMs - R3_WINDOW_MS).toISOString();
      v.push({ rule: "R3", code: "too_early", detail: `supply runs out ${new Date(runOutMs).toISOString()}; earliest refill ${earliestRefillAt}` });
    }
  }

  // ---- R4: a lab of the required type, taken within withinDays of now. ----
  if (lab) {
    if (!Array.isArray(labs)) {
      v.push(data("invalid_labs", "labs is not an array but a recent lab is required"));
    } else {
      const wanted = lab.type.trim().toLowerCase();
      const windowMs = lab.withinDays * DAY_MS;
      let recent = false;
      for (const l of labs) {
        if (!isObject(l) || typeof l.type !== "string" || l.type.trim().toLowerCase() !== wanted) continue;
        const takenMs = parseDateOnly(l.takenDate);
        if (takenMs === null) { v.push(data("invalid_lab_takenDate", `${lab.type} lab has invalid takenDate ${JSON.stringify(l.takenDate)}`)); continue; }
        if (takenMs > nowMs) { v.push(data("future_lab", `${lab.type} lab takenDate ${l.takenDate} is after now`)); continue; }
        if (nowMs - takenMs <= windowMs) recent = true;
      }
      if (!recent) v.push({ rule: "R4", code: "no_recent_lab", detail: `no ${lab.type} lab within ${lab.withinDays} days of now` });
    }
  }

  if (v.length === 0) return { action: "eligible", violations: [] };
  if (v.every((x) => x.rule === "R3") && earliestRefillAt) return { action: "too_early", earliestRefillAt, violations: v };
  return earliestRefillAt ? { action: "escalate", violations: v, earliestRefillAt } : { action: "escalate", violations: v };
}
