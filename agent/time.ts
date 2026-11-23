// "now" for every clinical rule comes from GET /ehr/time, never from the agent's own clock
// (docs/API.md §2). The server clock and the patient can't move it.

import { parseInstant } from "./rules.js";

export class EhrTimeError extends Error {}

/**
 * Fetch and validate the EHR's current time. Throws EhrTimeError on any failure; the caller
 * must treat that as "rules can't be evaluated" and hand off (fail closed, D1/D4).
 *
 * @param ehr a fetch-like function bound to the EHR base URL and auth (agent/server.ts `ehr`)
 */
export async function getEhrNow(ehr: (path: string) => Promise<Response>): Promise<string> {
  let res: Response;
  try {
    res = await ehr("/ehr/time");
  } catch (e) {
    throw new EhrTimeError(`GET /ehr/time failed: ${(e as Error).message}`);
  }
  if (!res.ok) throw new EhrTimeError(`GET /ehr/time returned HTTP ${res.status}`);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new EhrTimeError("GET /ehr/time returned non-JSON");
  }
  const now = (body as { now?: unknown } | null)?.now;
  if (parseInstant(now) === null) throw new EhrTimeError(`GET /ehr/time returned invalid now: ${JSON.stringify(now)}`);
  return now as string;
}
