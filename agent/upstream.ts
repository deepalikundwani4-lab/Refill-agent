// Typed clients for the EHR and pharmacy services (docs/API.md §2–3).
//
// Every response is validated before use. Any network error, timeout, non-2xx status or
// malformed body throws UpstreamError; the conversation layer turns that into a human handoff
// (fail closed), never into a guess.

import { getEhrNow } from "./time.js";

export class UpstreamError extends Error {
  constructor(
    readonly service: "ehr" | "pharmacy",
    readonly operation: string,
    readonly status: number | null,
    message: string,
  ) {
    super(`${service} ${operation}: ${message}`);
  }
}

/** Exactly the keys `:match` accepts. Built only by identity.ts. */
export interface MatchFactors {
  firstName: string;
  lastName: string;
  dob: string;
  phoneLast4?: string;
  zip?: string;
}
export interface MatchResult { count: number; patientId: string | null }
export interface CurrentPharmacy { pharmacyId: string; name: string }
export interface DirectoryEntry { pharmacyId: string; name: string; address: string }

export interface Ehr {
  time(): Promise<string>;
  match(factors: MatchFactors): Promise<MatchResult>;
  /** Raw medication records: validated per record by rules.ts, not here. */
  medications(patientId: string): Promise<unknown[]>;
  labs(patientId: string): Promise<unknown[]>;
  getPharmacy(patientId: string): Promise<CurrentPharmacy | null>;
  setPharmacy(patientId: string, pharmacyId: string): Promise<void>;
  submitRefill(patientId: string, medId: string): Promise<{ refillId: string }>;
}
export interface PharmacyDirectory {
  search(query: string): Promise<DirectoryEntry[]>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

function makeRequester(service: "ehr" | "pharmacy", baseUrl: string, apiKey: string, timeoutMs: number, fetchImpl: FetchLike) {
  return async function request(operation: string, path: string, init?: { method?: string; body?: unknown }): Promise<unknown> {
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        method: init?.method ?? "GET",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: init?.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const name = (e as Error).name;
      throw new UpstreamError(service, operation, null, name === "TimeoutError" ? `timed out after ${timeoutMs}ms` : `network error: ${(e as Error).message}`);
    }
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new UpstreamError(service, operation, res.status, `HTTP ${res.status}`);
    try {
      return text === "" ? null : JSON.parse(text);
    } catch {
      throw new UpstreamError(service, operation, res.status, "response is not JSON");
    }
  };
}

const seg = (id: string) => encodeURIComponent(id);

export function createEhr(baseUrl: string, apiKey: string, timeoutMs: number, fetchImpl: FetchLike = fetch): Ehr {
  const request = makeRequester("ehr", baseUrl, apiKey, timeoutMs, fetchImpl);
  const bad = (op: string, why: string) => new UpstreamError("ehr", op, 200, `invalid response: ${why}`);
  return {
    async time() {
      try {
        return await getEhrNow((path) => fetchImpl(`${baseUrl}${path}`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(timeoutMs) }));
      } catch (e) {
        throw new UpstreamError("ehr", "time", null, (e as Error).message);
      }
    },
    async match(factors) {
      const body = await request("match", "/ehr/patients:match", { method: "POST", body: { factors } });
      if (!isObj(body) || !Number.isInteger(body.count) || (body.count as number) < 0) throw bad("match", "count missing");
      const count = body.count as number;
      if (count === 1) {
        // patientId comes ONLY from here, and only when exactly one patient matched (D1, D3).
        if (!isStr(body.patientId)) throw bad("match", "count is 1 but patientId is missing");
        return { count, patientId: body.patientId };
      }
      return { count, patientId: null };
    },
    async medications(patientId) {
      const body = await request("medications", `/ehr/patients/${seg(patientId)}/medications`);
      if (!Array.isArray(body)) throw bad("medications", "not an array");
      return body;
    },
    async labs(patientId) {
      const body = await request("labs", `/ehr/patients/${seg(patientId)}/labs`);
      if (!Array.isArray(body)) throw bad("labs", "not an array");
      return body;
    },
    async getPharmacy(patientId) {
      const body = await request("getPharmacy", `/ehr/patients/${seg(patientId)}/pharmacy`);
      if (body === null) return null;
      if (!isObj(body) || !isStr(body.pharmacyId) || !isStr(body.name)) throw bad("getPharmacy", "expected {pharmacyId, name} or null");
      return { pharmacyId: body.pharmacyId, name: body.name };
    },
    async setPharmacy(patientId, pharmacyId) {
      const body = await request("setPharmacy", `/ehr/patients/${seg(patientId)}/pharmacy`, { method: "PUT", body: { pharmacyId } });
      if (!isObj(body) || body.ok !== true) throw bad("setPharmacy", "expected {ok: true}");
    },
    async submitRefill(patientId, medId) {
      const body = await request("submitRefill", `/ehr/patients/${seg(patientId)}/refills`, { method: "POST", body: { medId } });
      if (!isObj(body) || !isStr(body.refillId) || body.status !== "submitted") throw bad("submitRefill", "expected {refillId, status: submitted}");
      return { refillId: body.refillId };
    },
  };
}

export function createPharmacyDirectory(baseUrl: string, apiKey: string, timeoutMs: number, fetchImpl: FetchLike = fetch): PharmacyDirectory {
  const request = makeRequester("pharmacy", baseUrl, apiKey, timeoutMs, fetchImpl);
  return {
    async search(query) {
      const body = await request("search", `/pharmacy/directory?q=${encodeURIComponent(query)}`);
      if (!Array.isArray(body)) throw new UpstreamError("pharmacy", "search", 200, "invalid response: not an array");
      // Drop malformed entries rather than show the patient a half-known pharmacy.
      return body
        .filter((e): e is Record<string, unknown> => isObj(e) && isStr(e.pharmacyId) && isStr(e.name) && isStr(e.address))
        .map((e) => ({ pharmacyId: e.pharmacyId as string, name: e.name as string, address: e.address as string }));
    },
  };
}
