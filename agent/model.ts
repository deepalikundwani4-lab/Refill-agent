// The model call, behind a one-function interface so the conversation engine can be tested
// with a scripted fake model (no API calls, deterministic) and run for real with Claude.

import Anthropic from "@anthropic-ai/sdk";
import type { Config } from "./config.js";

export type ModelRequest = {
  system: string;
  tools: Anthropic.Beta.BetaTool[];
  messages: Anthropic.Beta.BetaMessageParam[];
};
export type CallModel = (req: ModelRequest) => Promise<Anthropic.Beta.BetaMessage>;

export function createAnthropicModel(cfg: Config): CallModel {
  // Credentials resolve from the environment (ANTHROPIC_API_KEY, etc.); never hardcoded.
  const client = new Anthropic({ timeout: cfg.modelTimeoutMs, maxRetries: 2 });
  return (req) =>
    client.beta.messages.create({
      model: cfg.modelId,
      max_tokens: 8000,
      system: req.system,
      tools: req.tools,
      messages: req.messages,
      // Thinking is always on for claude-opus-5-5; effort is the depth control (default medium).
      output_config: { effort: cfg.effort },
      // Cache the stable prefix (tools + system prompt) across turns.
      cache_control: { type: "ephemeral" },
      // If a safety classifier declines, let the API retry on a fallback model. A refusal that
      // survives the chain still reaches us as stop_reason "refusal" and is handed off.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
}
