import { existsSync } from "node:fs";

if (existsSync(".env")) process.loadEnvFile(".env");

type ProviderName = "anthropic" | "gemini" | "scripted";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface AppConfig {
  llmProvider: ProviderName;
  llmModel: string;
  llmEffort: Effort;
  companyName: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const provider = (env.LLM_PROVIDER ?? "anthropic") as ProviderName;
  if (provider !== "anthropic" && provider !== "gemini" && provider !== "scripted") {
    throw new Error(`Unknown LLM_PROVIDER "${provider}" (expected "anthropic", "gemini" or "scripted")`);
  }
  return {
    llmProvider: provider,
    // shortcut: default gemini model name may go stale, set LLM_MODEL to override.
    llmModel: env.LLM_MODEL ?? (provider === "gemini" ? "gemini-2.5-flash" : "claude-opus-5-5"),
    llmEffort: (env.LLM_EFFORT ?? "low") as Effort,
    companyName: "Harborline Insurance",
  };
}
