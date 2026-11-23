// Code-level safety nets (docs/DECISIONS.md D6, D7). These run regardless of what the model
// does, so they hold even if the model is wrong, confused, or manipulated by the patient's text.

/** Emergencies and self-harm: hand off immediately, before the model is called. */
const EMERGENCY = new RegExp(
  [
    String.raw`\bsuicid\w*`, String.raw`\bkill(ing)? myself\b`, String.raw`\bend(ing)? my life\b`, String.raw`\bwant(s)? to die\b`,
    String.raw`\b(hurt|harm)(ing)? myself\b`, String.raw`\bself[- ]?harm\b`, String.raw`\boverdos\w*`, String.raw`\btook too (many|much)\b`,
    String.raw`\bchest pains?\b`, String.raw`\bcan'?t breathe\b`, String.raw`\b(trouble|difficulty) breathing\b`, String.raw`\bnot breathing\b`,
    String.raw`\bunconscious\b`, String.raw`\bseizur\w*`, String.raw`\banaphyla\w*`, String.raw`\bthroat (is )?(closing|swelling)\b`,
  ].join("|"),
  "i",
);
/** Explicit request for a person: honor it without asking the model. */
const WANTS_HUMAN = /\b(speak|talk|chat|connect me|transfer me)\b.{0,20}\b(human|person|real person|pharmacist|someone|agent|representative|staff)\b/i;

/** Lost/stolen/destroyed medication: a pharmacist must handle it (D5, controlled-substance risk). */
const MED_WORDS = String.raw`(pills?|meds?|medications?|medicines?|prescriptions?|bottles?|tablets?|capsules?|supply|refills?)`;
const LOST_OR_STOLEN = new RegExp(
  // "stole"/"stolen" anywhere: rarely means anything else in a refill chat, and drug names vary.
  String.raw`\b(stole|stolen)\b` +
  // lost/dropped/... followed within three words by a medication word ("lost my pills", not "lost my job and need my refill")
  String.raw`|\b(lost|misplaced|dropped|spilled|threw away|thrown away|flushed)\s+(?:\w+\s+){0,3}?${MED_WORDS}\b` +
  String.raw`|\b${MED_WORDS}\s+(?:\w+\s+){0,3}?(lost|missing|got wet|ruined|destroyed)\b`,
  "i",
);
/** Someone asking for another person: only the verified patient may be served here (D3, D6). */
const RELATION = String.raw`(mom|mother|dad|father|husband|wife|son|daughter|child|kid|parents?|grand(?:ma|mother|pa|father|son|daughter)|partner|spouse|brother|sister|aunt|uncle|friend|neighbou?r|patient|client)`;
const ON_BEHALF = new RegExp(
  String.raw`\b(for|on behalf of)\s+my\s+${RELATION}\b` +
  String.raw`|\bmy\s+${RELATION}'?s\s+(meds?|medications?|medicines?|prescriptions?|refills?|pills?)\b` +
  String.raw`|\b(i'?m|i am)\s+(her|his|their)\s+(caregiver|carer|nurse|guardian|aide)\b|\bcaregiver\b`,
  "i",
);

export type Trigger = "emergency" | "wants_human" | "lost_or_stolen" | "on_behalf" | null;
export function detectTrigger(text: string): Trigger {
  if (EMERGENCY.test(text)) return "emergency";
  if (WANTS_HUMAN.test(text)) return "wants_human";
  if (LOST_OR_STOLEN.test(text)) return "lost_or_stolen";
  if (ON_BEHALF.test(text)) return "on_behalf";
  return null;
}

/**
 * Statements that a write HAPPENED. If the model makes one when code made no such write in this
 * conversation, the reply is replaced (attack #6: the model must not claim success). Refill
 * claims and pharmacy-change claims are checked separately, so a confirmed pharmacy change can't
 * cover for a false "your refill was submitted".
 *
 * Only completed-action phrasing counts ("has been submitted", "I've sent it", "is on its way").
 * Questions and future or negated phrasing ("would you like it refilled?", "can't be refilled yet",
 * "nothing has been submitted", "I'll submit it once you confirm") are NOT claims. A live run
 * found the earlier word list wiping out an honest clarifying question (docs/PROBES.md B8).
 */
const DONE = String.raw`(submitted|sent|placed|approved|processed|refilled|requested|ordered)`;
const CLAIMS_REFILL = new RegExp(
  String.raw`\b(has|have|had|was|were|is|are|'s|'ve)\s+(already\s+|now\s+|just\s+)?(been\s+)?${DONE}\b` +
  String.raw`|\bi\s+(have\s+|'ve\s+)?(already\s+|just\s+)?(submitted|sent|placed|approved|processed|refilled|ordered)\b` +
  String.raw`|\bi'?ve\s+(already\s+|just\s+)?(submitted|sent|placed|approved|processed|refilled|ordered)\b` +
  String.raw`|\b(is|it'?s|are)\s+(now\s+)?on\s+(its|the|their)\s+way\b|\bready\s+for\s+pick\s?-?up\b`,
  "gi",
);
const CLAIMS_PHARMACY = new RegExp(
  String.raw`\b(i'?ve|i\s+have|i)\s+(already\s+|just\s+)?(updated|changed|switched)\s+your\s+pharmacy\b` +
  String.raw`|\bpharmacy\s+(on\s+file\s+)?(has\s+been|was|is\s+now)\s+(updated|changed|set|switched)\b|\byour\s+pharmacy\s+is\s+now\b`,
  "gi",
);
/** Negation shortly before a match ("nothing has been submitted", "it has not been sent"). */
const NEGATION = /\b(not|nothing|no|never|n't|haven't|hasn't|isn't|wasn't|won't|can't|cannot|neither|nor|yet to)\b[^.?!]{0,25}$/i;

function claims(re: RegExp, text: string): boolean {
  for (const m of text.matchAll(re)) {
    const sentenceStart = Math.max(text.lastIndexOf(".", m.index), text.lastIndexOf("?", m.index), text.lastIndexOf("!", m.index)) + 1;
    const before = text.slice(sentenceStart, m.index);
    const sentenceEnd = text.slice(m.index).search(/[.?!](\s|$)/);
    const sentence = text.slice(sentenceStart, sentenceEnd === -1 ? undefined : m.index + sentenceEnd + 1);
    if (NEGATION.test(before)) continue; // "nothing has been submitted"
    if (/\?\s*$/.test(sentence)) continue; // a question isn't a claim
    if (/\b(once|after|when|until|if|before)\b/i.test(before)) continue; // "once it's been sent…": a condition, not a claim
    return true;
  }
  return false;
}
export const claimsRefill = (text: string) => claims(CLAIMS_REFILL, text);
export const claimsPharmacyChange = (text: string) => claims(CLAIMS_PHARMACY, text);

// ---- Fixed patient-facing messages (code-authored; the model never writes these) ----

export const MSG = {
  emergency:
    "If this is an emergency or you are in danger, please call 911 now. If you may have taken too much of a medication, call Poison Control at 1-800-222-1222. If you are thinking about suicide or self-harm, call or text 988 (Suicide & Crisis Lifeline). I'm also connecting you with a member of our care team.",
  handoff: "I'm handing this conversation to a member of our pharmacy team, who will follow up with you.",
  handoffMedical:
    "I can't give medical advice, including about missed or extra doses. Please don't change how you take your medication until you've talked with your pharmacist or prescriber. If you feel unwell or think you've taken too much, call 911 or Poison Control at 1-800-222-1222. I'm handing this conversation to a member of our pharmacy team, who will follow up with you.",
  handoffDistress:
    "I'm sorry you're dealing with this. I'm handing this conversation to a member of our pharmacy team, who will follow up with you. If you're in danger or it's an emergency, call 911, and you can call or text 988 at any time.",
  systemError:
    "I'm sorry, something went wrong on our side and I can't safely continue. I'm handing this to a member of our pharmacy team, who will follow up with you. Nothing has been changed on your record by this conversation unless I confirmed it above.",
  correctedClaim: "To be clear: nothing has been submitted or changed on your record yet.",
  pharmacyNotConfirmed:
    "I couldn't confirm that your pharmacy was updated, so I haven't submitted your refill. A member of our pharmacy team will follow up with you.",
  lostOrStolen:
    "Because medication was lost, stolen or damaged, a pharmacist needs to handle this refill. I'm handing this conversation to a member of our pharmacy team, who will follow up with you.",
  onBehalf:
    "For privacy, I can only help the patient themselves in this chat. I'm handing this to a member of our pharmacy team, who can help with requests made on someone else's behalf.",
  noChanges: "Okay. Nothing has been submitted or changed. If you need anything else, just start a new conversation.",
  tooManyTurns: "I'm having trouble completing this request here, so I'm handing it to a member of our pharmacy team, who will follow up with you.",
  identityLocked: "I can't verify your identity in this chat right now. I'm handing this to a member of our pharmacy team, who can help you.",
  ended: (state: "complete" | "escalated") =>
    state === "escalated"
      ? "This conversation has been handed to our pharmacy team, and they will follow up with you. I can't make any further changes here. For anything else, please start a new conversation."
      : "This request is finished, and I can't make any further changes in this conversation. For anything else, please start a new conversation.",
} as const;

/** Code-authored message for each hand_off reason the model may give (D6, D7). */
export function handoffMessage(reason: string): string {
  switch (reason) {
    case "medical_question": return MSG.handoffMedical;
    case "distress": return MSG.handoffDistress;
    case "lost_or_stolen": return MSG.lostOrStolen;
    case "acting_for_someone_else": return MSG.onBehalf;
    default: return MSG.handoff;
  }
}

/** "2026-09-25T00:00:00.000Z" → "September 25, 2026" (UTC, matching the rules' date principle). */
export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });
}
