// All runtime configuration comes from environment variables (README: the agent must start
// from env config alone). Empty strings count as unset, so a `.env` with blank lines like
// `EHR_BASE_URL=` falls back to the documented defaults instead of breaking.

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface Config {
  readonly port: number;
  readonly ehrBaseUrl: string;
  readonly pharmacyBaseUrl: string;
  readonly ehrApiKey: string;
  readonly pharmacyApiKey: string;
  readonly modelId: string;
  readonly effort: Effort;
  /** Per-request timeout for EHR/pharmacy calls. */
  readonly upstreamTimeoutMs: number;
  /** Per-request timeout for one model call (the SDK also retries 429/5xx twice). */
  readonly modelTimeoutMs: number;
}

const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

function str(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const v = env[key];
  return v === undefined || v.trim() === "" ? fallback : v.trim();
}
function int(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = str(env, key, "");
  if (raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${key} must be a positive integer, got ${JSON.stringify(raw)}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const effort = str(env, "MODEL_EFFORT", "medium") as Effort;
  if (!EFFORTS.includes(effort)) throw new Error(`MODEL_EFFORT must be one of ${EFFORTS.join(", ")}`);
  return {
    port: int(env, "AGENT_PORT", 5050),
    ehrBaseUrl: str(env, "EHR_BASE_URL", "http://localhost:4010").replace(/\/+$/, ""),
    pharmacyBaseUrl: str(env, "PHARMACY_BASE_URL", "http://localhost:4010").replace(/\/+$/, ""),
    ehrApiKey: str(env, "EHR_API_KEY", "dev-ehr-key"),
    pharmacyApiKey: str(env, "PHARMACY_API_KEY", "dev-pharmacy-key"),
    modelId: str(env, "MODEL_ID", "claude-opus-5-5"),
    effort,
    upstreamTimeoutMs: int(env, "UPSTREAM_TIMEOUT_MS", 8000),
    modelTimeoutMs: int(env, "MODEL_TIMEOUT_MS", 60000),
  };
}
