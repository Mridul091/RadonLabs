// Text chat with the receptionist: `npm run chat`.
import { createInterface } from "node:readline";
import { Receptionist } from "../agent/receptionist.js";
import { createSession } from "../agent/session.js";
import { redactForLog } from "../agent/transcript.js";
import { loadConfig } from "../config.js";
import { createRepository } from "../data/repository.js";
import { createProvider, LLMError } from "../llm/index.js";

function friendlyError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return `Could not start the chat: ${msg}\nIf you have no Anthropic credentials, try \`LLM_PROVIDER=scripted npm run chat\`, run \`ant auth login\`, or set ANTHROPIC_API_KEY.`;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const provider = createProvider(config);
  const session = createSession("text", process.env.CALLER_PHONE);
  const receptionist = new Receptionist({
    provider,
    repo: createRepository(),
    companyName: config.companyName,
    onProviderError: (e) => {
      if (e instanceof LLMError && e.kind === "auth") {
        console.error(`\n[setup] ${friendlyError(e)}`);
      } else {
        console.error(`\n[provider error] ${redactForLog(session, e instanceof Error ? e.message : String(e))}`);
      }
    },
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(`\nAgent: ${await receptionist.start(session)}`);
    // Async line iteration (not rl.question) so the loop also ends cleanly when stdin closes (piped input).
    process.stdout.write("\nYou: ");
    for await (const raw of rl) {
      const line = raw.trim();
      if (line === "/quit") break;
      if (line) {
        const reply = await receptionist.respond(session, line);
        if (reply) console.log(`\nAgent: ${reply}`);
      }
      if (session.ended) break;
      process.stdout.write("\nYou: ");
    }
  } finally {
    rl.close();
  }

  if (!session.outcome && !session.ended) session.outcome = "abandoned";
  session.endedAt ??= new Date().toISOString();
  console.log("\n--- Call summary ---");
  console.log(`Outcome:         ${session.outcome ?? "none"}`);
  console.log(`Transfer reason: ${session.transferReason ?? "-"}`);
  console.log(`Callback id:     ${session.callbackId ?? "-"}`);
  console.log(`Transfer summary: ${session.transferSummary ?? "-"}`);
  console.log(`Verified:        ${session.verifiedHolderId ? "yes" : "no"}`);
  console.log("\n--- Transcript (redacted) ---");
  for (const t of session.transcript) console.log(`[${t.role}] ${t.text}`);
}

main().catch((e) => {
  console.error(friendlyError(e));
  process.exitCode = 1;
});
