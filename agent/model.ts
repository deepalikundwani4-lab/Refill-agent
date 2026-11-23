// The LLM layer. The model only ever acts through the tools in conversation.ts; it never reaches
// the EHR, the pharmacy, or the conversation state directly.
//
// Behind a one-function interface (CallModel) so the conversation engine can be tested with a
// scripted fake model (no API calls, deterministic) and run for real with Claude.
//
// Credentials: the API key is read from the ANTHROPIC_API_KEY environment variable only, never
// hardcoded. If it is missing, the server still starts; each conversation then hands off with a
// fixed message instead of crashing (ModelConfigError → escalated).

import Anthropic from "@anthropic-ai/sdk";
import type { Config } from "./config.js";

export type ModelRequest = {
  system: string;
  tools: Anthropic.Beta.BetaTool[];
  messages: Anthropic.Beta.BetaMessageParam[];
};
export type CallModel = (req: ModelRequest) => Promise<Anthropic.Beta.BetaMessage>;

export class ModelConfigError extends Error {}

/** Minimal surface of the SDK client we use: lets tests inject a fake without network access. */
export interface MessagesClient {
  beta: { messages: { create(params: Anthropic.Beta.MessageCreateParamsNonStreaming): Promise<Anthropic.Beta.BetaMessage> } };
}

/** The exact request sent to the API. Pure, so its shape is unit-tested. */
export function buildRequest(cfg: Pick<Config, "modelId" | "effort">, req: ModelRequest): Anthropic.Beta.MessageCreateParamsNonStreaming {
  return {
    model: cfg.modelId,
    max_tokens: 8000,
    system: req.system,
    tools: req.tools,
    // auto (the default): forced tool choice is not supported on this model. The model may
    // answer in text, but it can only ACT through these tools.
    tool_choice: { type: "auto" },
    messages: req.messages,
    // Thinking is always on for claude-opus-5-5 (adaptive); effort is the depth control.
    output_config: { effort: cfg.effort },
    // Cache the stable prefix (tools + system prompt) across turns.
    cache_control: { type: "ephemeral" },
    // If a safety classifier declines, the API retries on a fallback model. A refusal that
    // survives the chain still reaches us as stop_reason "refusal" and is handed off.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  };
}

export function createAnthropicModel(
  cfg: Config,
  env: NodeJS.ProcessEnv = process.env,
  makeClient: (apiKey: string) => MessagesClient = (apiKey) => new Anthropic({ apiKey, timeout: cfg.modelTimeoutMs, maxRetries: 2 }),
): CallModel {
  let client: MessagesClient | null = null;
  return async (req) => {
    if (!client) {
      const apiKey = env.ANTHROPIC_API_KEY?.trim();
      if (!apiKey) throw new ModelConfigError("ANTHROPIC_API_KEY is not set");
      client = makeClient(apiKey);
    }
    return client.beta.messages.create(buildRequest(cfg, req));
  };
}
