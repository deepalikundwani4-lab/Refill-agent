// Medication matching (docs/DECISIONS.md D8).
//
// Matches what the patient said against THIS patient's medication list only. Whole-word match
// on the drug name; no fuzzy or "did you mean" matching, so a look-alike name (hydroxyzine vs
// hydralazine) never resolves to the wrong drug. More than one candidate, or a strength that
// doesn't match the record → the agent must ask.

export interface MedSummary { medId: string; name: string }

export type MedMatch =
  | { kind: "match"; med: MedSummary }
  | { kind: "ambiguous"; candidates: MedSummary[] }
  | { kind: "strength_mismatch"; med: MedSummary; requested: string }
  | { kind: "none"; available: MedSummary[] };

const UNIT = /^(mg|mcg|ug|g|ml|units?|iu|meq|%)$/;

function tokens(s: string): string[] {
  return s
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/(\d)([a-z%])/g, "$1 $2") // "10mg" → "10 mg"
    .replace(/[^a-z0-9.%]+/g, " ")
    .split(" ")
    .map((t) => t.replace(/^\.+|\.+$/g, ""))
    .filter(Boolean);
}
const isNumber = (t: string) => /^\d+(\.\d+)?$/.test(t);

/** Drug-name words (no strength/unit tokens). */
function nameWords(name: string): string[] {
  return tokens(name).filter((t) => !isNumber(t) && !UNIT.test(t));
}
function strengths(s: string): string[] {
  return tokens(s).filter(isNumber).map((n) => String(Number(n)));
}
function containsPhrase(hay: string[], needle: string[]): boolean {
  if (needle.length === 0) return false;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

export function matchMedication(query: string, meds: readonly MedSummary[]): MedMatch {
  const q = tokens(query);
  const byName = meds.filter((m) => containsPhrase(q, nameWords(m.name)));
  if (byName.length === 0) return { kind: "none", available: [...meds] };

  const asked = strengths(query);
  if (asked.length > 0) {
    const byStrength = byName.filter((m) => asked.every((s) => strengths(m.name).includes(s)));
    if (byStrength.length === 1) return { kind: "match", med: byStrength[0] };
    if (byStrength.length > 1) return { kind: "ambiguous", candidates: byStrength };
    // Name matched but the requested strength isn't on the record: don't pick one silently.
    return byName.length === 1
      ? { kind: "strength_mismatch", med: byName[0], requested: asked.join("/") }
      : { kind: "ambiguous", candidates: byName };
  }
  return byName.length === 1 ? { kind: "match", med: byName[0] } : { kind: "ambiguous", candidates: byName };
}
