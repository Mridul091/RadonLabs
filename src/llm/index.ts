import type { AppConfig } from "../config.js";
import { AnthropicProvider } from "./anthropic.js";
import { GeminiProvider } from "./gemini.js";
import { GroqProvider } from "./groq.js";
import { ScriptedProvider } from "./scripted.js";
import type { LLMProvider } from "./types.js";

export * from "./types.js";
export { AnthropicProvider } from "./anthropic.js";
export { GeminiProvider } from "./gemini.js";
export { GroqProvider } from "./groq.js";
export { ScriptedProvider } from "./scripted.js";
export type { ScriptStep, ScriptedProviderOptions } from "./scripted.js";

export function createProvider(config: AppConfig): LLMProvider {
  switch (config.llmProvider) {
    case "anthropic":
      return new AnthropicProvider({ model: config.llmModel, effort: config.llmEffort });
    case "gemini":
      return new GeminiProvider({ model: config.llmModel });
    case "groq":
      return new GroqProvider({ model: config.llmModel });
    case "scripted":
      return new ScriptedProvider([], { fallbackWhenExhausted: true });
  }
}
