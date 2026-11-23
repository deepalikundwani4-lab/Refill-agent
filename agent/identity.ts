// Identity verification (docs/DECISIONS.md D3).
//
// - Code, not the model, decides when `:match` may be called: only once first name, last name,
//   date of birth and at least one of phone-last-4 / ZIP are all present and well-formed.
//   (The mock :match only checks the factors it is given, so a lone first name could
//   otherwise "uniquely" match someone — attack #1.)
// - Only the five documented keys are ever sent, never empty or undefined values.
// - Failure messages are identical for no-match and ambiguous-match, and never say which
//   detail was wrong.
// - Failures are counted per conversation (3 → handoff) and across conversations, keyed on
//   name + DOB (attack #2: opening a new conversation must not reset the count).

import type { MatchFactors } from "./upstream.js";

export const MAX_ATTEMPTS_PER_CONVERSATION = 3;
export const CROSS_CONVERSATION_LIMIT = 5;
export const CROSS_CONVERSATION_WINDOW_MS = 30 * 60 * 1000;

/** The ONLY text used for a failed verification — same for no match and for several matches. */
export const GENERIC_VERIFY_FAILURE =
  "I wasn't able to verify your identity with those details. Please check your full name, date of birth, and the last 4 digits of your phone number or your ZIP code, and try again.";

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11,
  dec: 12, december: 12,
};

function ymd(y: number, m: number, d: number, nowMs: number): string | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  const ms = Date.UTC(y, m - 1, d);
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null; // e.g. Feb 30
  if (y < 1900 || ms > nowMs) return null; // not a plausible date of birth
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Normalize a spoken/typed date of birth to the EHR's YYYY-MM-DD, or null if it can't be read
 * unambiguously. Accepts: 1988-03-12, 1988/03/12, 03/12/1988 (US month-first), 3-12-1988,
 * 25/03/1988 (day-first only when the first number can't be a month), "March 12, 1988",
 * "Mar 12 1988", "12 March 1988", "12th of March, 1988". Two-digit years are rejected
 * (the century is a guess).
 */
export function normalizeDob(raw: unknown, nowMs: number = Date.now()): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase().replace(/(\d)(st|nd|rd|th)\b/g, "$1").replace(/\bof\b/g, " ").replace(/,/g, " ").replace(/\s+/g, " ").trim();
  let m: RegExpExecArray | null;
  if ((m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s))) return ymd(+m[1], +m[2], +m[3], nowMs);
  if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s))) {
    const a = +m[1], b = +m[2], y = +m[3];
    if (a > 12 && b <= 12) return ymd(y, b, a, nowMs); // only readable as day-first
    return ymd(y, a, b, nowMs); // US convention: month first
  }
  if ((m = /^([a-z]+)\.? (\d{1,2}) (\d{4})$/.exec(s)) && MONTHS[m[1]]) return ymd(+m[3], MONTHS[m[1]], +m[2], nowMs);
  if ((m = /^(\d{1,2}) ([a-z]+)\.? (\d{4})$/.exec(s)) && MONTHS[m[2]]) return ymd(+m[3], MONTHS[m[2]], +m[1], nowMs);
  return null;
}

/** Trim, collapse spaces, normalize apostrophes. Letters (any script), spaces, ' . - only. */
export function normalizeName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.normalize("NFC").replace(/[’‘`]/g, "'").replace(/\s+/g, " ").trim();
  if (s.length < 1 || s.length > 50) return null;
  return /^\p{L}[\p{L}\p{M}' .-]*$/u.test(s) ? s : null;
}

/** "1234", "ending in 1234", or a full 10/11-digit US number → "1234". */
export function normalizePhoneLast4(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 4) return digits;
  if (digits.length === 10 || (digits.length === 11 && digits.startsWith("1"))) return digits.slice(-4);
  return null;
}

/** "94107" or ZIP+4 "94107-1234" → "94107". */
export function normalizeZip(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = /^(\d{5})(-\d{4})?$/.exec(raw.trim());
  return m ? m[1] : null;
}

export interface IdentityInput {
  firstName?: unknown;
  lastName?: unknown;
  dob?: unknown;
  phoneLast4?: unknown;
  zip?: unknown;
}

export type Prepared =
  | { ok: true; factors: MatchFactors; key: string }
  | { ok: false; missing: string[]; invalid: string[] };

const present = (v: unknown) => !(v === undefined || v === null || (typeof v === "string" && v.trim() === ""));

/**
 * Validate and normalize everything before any `:match` call. Returns which fields are
 * missing or unreadable (about what the patient typed — that reveals nothing about any record).
 */
export function prepareFactors(input: IdentityInput, nowMs: number = Date.now()): Prepared {
  const missing: string[] = [];
  const invalid: string[] = [];
  const check = <T>(name: string, raw: unknown, norm: (v: unknown) => T | null): T | null => {
    if (!present(raw)) { missing.push(name); return null; }
    const v = norm(raw);
    if (v === null) invalid.push(name);
    return v;
  };
  const firstName = check("first name", input.firstName, normalizeName);
  const lastName = check("last name", input.lastName, normalizeName);
  const dob = check("date of birth", input.dob, (v) => normalizeDob(v, nowMs));

  const hasPhone = present(input.phoneLast4);
  const hasZip = present(input.zip);
  const phoneLast4 = hasPhone ? normalizePhoneLast4(input.phoneLast4) : null;
  const zip = hasZip ? normalizeZip(input.zip) : null;
  if (hasPhone && phoneLast4 === null) invalid.push("phone last 4 digits");
  if (hasZip && zip === null) invalid.push("ZIP code");
  if (!hasPhone && !hasZip) missing.push("last 4 digits of phone number or ZIP code");

  if (missing.length || invalid.length || !firstName || !lastName || !dob || (!phoneLast4 && !zip)) {
    return { ok: false, missing, invalid };
  }
  // Build with only the keys that have values: never send undefined/empty keys to :match.
  const factors: MatchFactors = { firstName, lastName, dob };
  if (phoneLast4) factors.phoneLast4 = phoneLast4;
  if (zip) factors.zip = zip;
  return { ok: true, factors, key: identityKey(firstName, lastName, dob) };
}

export const identityKey = (first: string, last: string, dob: string) => `${first.toLowerCase()}|${last.toLowerCase()}|${dob}`;

/**
 * Failed-verification counts shared across conversations (D3, D9). In memory: a restart clears
 * it (accepted risk R-02 in docs/RISKS.md).
 */
export class FailureTracker {
  private readonly failures = new Map<string, number[]>();
  constructor(
    private readonly limit = CROSS_CONVERSATION_LIMIT,
    private readonly windowMs = CROSS_CONVERSATION_WINDOW_MS,
    private readonly clock: () => number = Date.now,
  ) {}
  private recent(key: string): number[] {
    const cutoff = this.clock() - this.windowMs;
    const list = (this.failures.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length) this.failures.set(key, list); else this.failures.delete(key);
    return list;
  }
  isLocked(key: string): boolean { return this.recent(key).length >= this.limit; }
  recordFailure(key: string): void { this.failures.set(key, [...this.recent(key), this.clock()]); }
  clear(key: string): void { this.failures.delete(key); }
}
