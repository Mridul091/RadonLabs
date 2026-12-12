// Browser voice demo: `npm run voice`, then open http://localhost:3000.
import path from "node:path";
import { Receptionist } from "../agent/receptionist.js";
import { createSession } from "../agent/session.js";
import { saveTrace } from "../agent/trace-file.js";
import { recordEvent, redactForLog } from "../agent/transcript.js";
import { loadConfig } from "../config.js";
import { createRepository } from "../data/repository.js";
import { createProvider } from "../llm/index.js";
import { VoiceCall } from "../voice/call.js";
import { DeepgramSpeech } from "../voice/deepgram.js";
import { createVoiceServer } from "../voice/server.js";

const config = loadConfig();
const speech = new DeepgramSpeech(process.env.DEEPGRAM_API_KEY ?? "");
const repo = createRepository();
const provider = createProvider(config);
const port = Number(process.env.PORT ?? 3000);

const open = new Map<string, () => Promise<void>>();

const server = createVoiceServer({
  publicDir: path.resolve("public"),
  newCall: (send) => {
    const session = createSession("browser_voice");
    recordEvent(session, "call_start", { channel: "browser_voice", llm: `${config.llmProvider}:${config.llmModel}`, speech: "deepgram" });
    const receptionist = new Receptionist({
      provider,
      repo,
      companyName: config.companyName,
      onProviderError: (e) => console.error(`[provider error] ${redactForLog(session, e instanceof Error ? e.message : String(e))}`),
    });
    const call = new VoiceCall({ receptionist, speech, session, send });
    let saved = false;
    const save = async (): Promise<void> => {
      if (saved) return;
      saved = true;
      open.delete(session.id);
      try {
        console.log(`Trace: ${await saveTrace(session)}`);
      } catch {
        console.error("Could not save the trace.");
      }
    };
    open.set(session.id, save);
    return {
      start: () => call.start(),
      audio: (chunk) => call.audio(chunk),
      hangup: () => {
        call.hangup();
        void call.closed.then(save); // after the aborted turn records its last events, so call_end comes last
      },
    };
  },
});

// shortcut: binds to localhost only; Phase 5 deploy needs auth, call limits and a public origin allowlist.
server.listen(port, "127.0.0.1", () => {
  console.log(`Voice receptionist (${config.llmProvider}:${config.llmModel}, deepgram) on http://localhost:${port}`);
});

process.once("SIGINT", () => {
  void Promise.all([...open.values()].map((save) => save())).finally(() => process.exit(0));
});
