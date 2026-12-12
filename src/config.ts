import { existsSync } from "node:fs";

if (existsSync(".env")) process.loadEnvFile(".env");

type ProviderName = "anthropic" | "gemini" | "groq" | "scripted";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

const DEFAULT_MODEL: Record<ProviderName, string> = {
  anthropic: "claude-opus-5-5",
  gemini: "gemini-3.1-flash-lite",
  groq: "openai/gpt-oss-120b",
  scripted: "claude-opus-5-5",
};

export interface AppConfig {
  llmProvider: ProviderName;
  llmModel: string;
  llmEffort: Effort;
  companyName: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const provider = (env.LLM_PROVIDER ?? "anthropic") as ProviderName;
  if (provider !== "anthropic" && provider !== "gemini" && provider !== "groq" && provider !== "scripted") {
    throw new Error(`Unknown LLM_PROVIDER "${provider}" (expected "anthropic", "gemini", "groq" or "scripted")`);
  }
  return {
    llmProvider: provider,
    // shortcut: default gemini model name may go stale (gemini-2.5-flash was retired for new users), set LLM_MODEL to override.
    llmModel: env.LLM_MODEL ?? DEFAULT_MODEL[provider],
    llmEffort: (env.LLM_EFFORT ?? "low") as Effort,
    companyName: "Harborline Insurance",
  };
}
