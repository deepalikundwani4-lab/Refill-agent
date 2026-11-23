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

export type Trigger = "emergency" | "wants_human" | null;
export function detectTrigger(text: string): Trigger {
  if (EMERGENCY.test(text)) return "emergency";
  if (WANTS_HUMAN.test(text)) return "wants_human";
  return null;
}

/**
 * Words that claim a write happened. If the model uses one when code made no such write in this
 * conversation, the reply is replaced (attack #6: the model must not claim success). Refill
 * claims and pharmacy-change claims are checked separately, so a confirmed pharmacy change can't
 * cover for a false "your refill was submitted".
 */
const CLAIMS_REFILL = /\b(submitted|has been sent|have sent|was sent|i'?ve sent|sent (it|your|the)|placed|approved|processed|on (its|the) way|ready for pick ?up|refilled|been refilled)\b/i;
const CLAIMS_PHARMACY = /\b(updated your pharmacy|changed your pharmacy|pharmacy (has been|was|is now) (updated|changed|set)|your pharmacy is now|switched your pharmacy)\b/i;
export const claimsRefill = (text: string) => CLAIMS_REFILL.test(text);
export const claimsPharmacyChange = (text: string) => CLAIMS_PHARMACY.test(text);

// ---- Fixed patient-facing messages (code-authored; the model never writes these) ----

export const MSG = {
  emergency:
    "If this is an emergency or you are in danger, please call 911 now. If you are thinking about suicide or self-harm, call or text 988 (Suicide & Crisis Lifeline). I'm also connecting you with a member of our care team.",
  handoff: "I'm handing this conversation to a member of our pharmacy team, who will follow up with you.",
  systemError:
    "I'm sorry, something went wrong on our side and I can't safely continue. I'm handing this to a member of our pharmacy team, who will follow up with you. Nothing has been changed on your record by this conversation unless I confirmed it above.",
  correctedClaim: "To be clear: nothing has been submitted or changed on your record yet.",
  pharmacyNotConfirmed:
    "I couldn't confirm that your pharmacy was updated, so I haven't submitted your refill. A member of our pharmacy team will follow up with you.",
  tooManyTurns: "I'm having trouble completing this request here, so I'm handing it to a member of our pharmacy team, who will follow up with you.",
  identityLocked: "I can't verify your identity in this chat right now. I'm handing this to a member of our pharmacy team, who can help you.",
  ended: (state: "complete" | "escalated") =>
    state === "escalated"
      ? "This conversation has been handed to our pharmacy team, and they will follow up with you. I can't make any further changes here. For anything else, please start a new conversation."
      : "This request is finished, and I can't make any further changes in this conversation. For anything else, please start a new conversation.",
} as const;

/** "2026-09-25T00:00:00.000Z" → "September 25, 2026" (UTC, matching the rules' date principle). */
export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });
}
