// Persists a call's (already redacted) trace events as JSONL: one file per call under traces/.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CallSession } from "./session.js";
import { recordEvent } from "./transcript.js";

export async function saveTrace(session: CallSession, dir = "traces"): Promise<string> {
  if (!session.events.some((e) => e.type === "call_end")) {
    recordEvent(session, "call_end", {
      outcome: session.outcome,
      transferReason: session.transferReason,
      verified: !!session.verifiedHolderId,
      durationMs: Date.parse(session.endedAt ?? new Date().toISOString()) - Date.parse(session.startedAt),
      turns: session.traceTurn ?? 0,
    });
  }
  const stamp = session.startedAt.replace(/\.\d+Z$/, "").replace(/[-:]/g, "").replace("T", "-");
  const file = path.join(dir, `${stamp}-${session.id.slice(0, 8)}.jsonl`);
  await mkdir(dir, { recursive: true });
  await writeFile(file, session.events.map((e) => JSON.stringify(e)).join("\n") + "\n", { mode: 0o600 }); // owner-only: traces hold caller details
  return file;
}
