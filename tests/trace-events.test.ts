import { describe, expect, it } from "vitest";
import { Receptionist } from "../src/agent/receptionist.js";
import { createSession } from "../src/agent/session.js";
import { InMemoryRepository } from "../src/data/repository.js";
import { LLMError, ScriptedProvider, type ScriptStep } from "../src/llm/index.js";
import { VoiceCall } from "../src/voice/call.js";
import { ScriptedSpeech } from "../src/voice/scripted.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { saveTrace } from "../src/agent/trace-file.js";

const verifyCall = {
  id: "c1",
  name: "verify_identity",
  input: { full_name: "Maria Gonzalez", date_of_birth: "March 17, 1984", policy_number: "HL-H-100234", phone: null, zip_code: null },
};

function setup(script: ScriptStep[]) {
  const bot = new Receptionist({ provider: new ScriptedProvider(script), repo: new InMemoryRepository(), companyName: "Harborline Insurance" });
  return { bot, session: createSession("text") };
}
const summary = (s: { events: { type: string; turn: number; data: Record<string, unknown> }[] }) =>
  s.events.map((e) => `${e.turn}:${e.type}${e.type === "agent_say" ? `(${e.data.source})` : ""}`);

describe("trace events", () => {
  it("records a verified policy turn in order", async () => {
    const { bot, session } = setup([
      { text: "Hello." },
      { toolCalls: [verifyCall] },
      { toolCalls: [{ id: "c2", name: "get_policy_details", input: { product: "health" } }] },
      { text: "Your deductible is one thousand dollars." },
    ]);
    await bot.start(session);
    await bot.respond(session, "What's my deductible?");
    expect(summary(session)).toEqual([
      "0:model_call", "0:agent_say(model)", "0:turn_end",
      "1:caller_utterance", "1:model_call", "1:agent_say(filler)", "1:tool_call", "1:model_call", "1:tool_call", "1:model_call",
      "1:agent_say(model)", "1:turn_end",
    ]);
    const calls = session.events.filter((e) => e.type === "model_call");
    expect(calls[1]!.data).toMatchObject({ round: 0, tools: ["verify_identity"] });
    expect(session.events.find((e) => e.type === "tool_call")!.data).toMatchObject({ name: "verify_identity", ok: true });
  });

  it("fixed-line source and model_error kind on provider error", async () => {
    const { bot, session } = setup([
      { text: "Hello" },
      () => {
        throw new LLMError("down", "unknown");
      },
    ]);
    await bot.start(session);
    await bot.respond(session, "hi");
    const err = session.events.find((e) => e.type === "model_error")!;
    expect(err.data).toMatchObject({ round: 0, kind: "unknown", message: "down" });
    expect(session.events.filter((e) => e.type === "agent_say").at(-1)!.data.source).toBe("fixed");
    expect(session.events.at(-1)!.type).toBe("turn_end");
  });

  it("redacts caller values, and re-redacts earlier events once learned", async () => {
    const { bot, session } = setup([
      { text: "Hello" },
      { toolCalls: [verifyCall] },
      { toolCalls: [{ id: "c2", name: "get_claim_status", input: { claim_number: null } }] },
      { text: "Under review." },
    ]);
    await bot.start(session);
    await bot.respond(session, "dob 03/17/1984, policy HL-H-100234, about my MRI of left knee claim");
    const json = JSON.stringify(session.events);
    for (const bad of ["03/17/1984", "HL-H-100234", "MRI of left knee"]) expect(json).not.toContain(bad);
    expect(session.events.find((e) => e.type === "caller_utterance")!.data.text).toContain("[DOB]");
  });

  it("voice: records first_audio and barge_in", async () => {
    const session = createSession("browser_voice");
    const provider = new ScriptedProvider([{ text: "Hello." }, { text: "First sentence. Second sentence. Third sentence." }]);
    const speech = new ScriptedSpeech({ chunks: 3, delayMs: 20 });
    const receptionist = new Receptionist({ provider, repo: new InMemoryRepository(), companyName: "Harborline Insurance" });
    const call = new VoiceCall({ receptionist, speech, session, send: () => undefined, log: () => undefined });
    await call.start();
    speech.final("tell me");
    speech.endUtterance();
    for (let i = 0; i < 200 && !session.events.some((e) => e.type === "first_audio"); i++) await new Promise((r) => setTimeout(r, 5));
    speech.interim("wait, stop");
    const fa = session.events.find((e) => e.type === "first_audio")!;
    expect(typeof fa.data.msSinceCallerStopped).toBe("number");
    expect(session.events.find((e) => e.type === "barge_in")!.data).toEqual({ heard: "First sentence." });
  });

  it("tool results are redacted before being cut to 300 chars", async () => {
    const { bot, session } = setup([
      { text: "Hello." },
      { toolCalls: [verifyCall] },
      { toolCalls: [{ id: "c2", name: "get_policy_details", input: { product: "health" } }] },
      { text: "Done." },
    ]);
    await bot.start(session);
    await bot.respond(session, "deductible?");
    const ev = session.events.find((e) => e.type === "tool_call" && e.data.name === "get_policy_details")!;
    const line = session.transcript.find((e) => e.role === "tool" && e.text.startsWith("get_policy_details"))!.text;
    expect(line.slice("get_policy_details: ".length).startsWith(ev.data.result as string)).toBe(true);
    expect(JSON.stringify(session.events)).not.toContain("HL-H-100234");
  });

  it("hangup mid-reply: the aborted turn's events land before call_end", async () => {
    const bot = new Receptionist({ provider: new ScriptedProvider([{ text: "Hello there. More words. And more." }]), repo: new InMemoryRepository(), companyName: "Harborline Insurance" });
    const speech = new ScriptedSpeech({ chunks: 3, delayMs: 20 });
    const session = createSession("browser_voice");
    const call = new VoiceCall({ receptionist: bot, speech, session, send: () => {}, log: () => {} });
    const started = call.start();
    await new Promise((r) => setTimeout(r, 30));
    call.hangup();
    await call.closed;
    await saveTrace(session, await mkdtemp(path.join(tmpdir(), "trace-")));
    await started;
    const types = session.events.map((e) => e.type);
    expect(types.at(-1)).toBe("call_end");
    expect(types).toContain("turn_end");
    expect(types.filter((t) => t === "call_end")).toHaveLength(1);
  });

  it("name, phone and ZIP are scrubbed from earlier events once verify_identity runs, even when it fails", async () => {
    const wrong = { id: "v", name: "verify_identity", input: { full_name: "Omar Rahman", date_of_birth: "1999-01-01", policy_number: null, phone: "713-555-0199", zip_code: "77002" } };
    const { bot, session } = setup([{ text: "Hello." }, { toolCalls: [wrong] }, { text: "Those details don't match." }]);
    await bot.start(session);
    await bot.respond(session, "I'm Omar Rahman, phone (713) 555-0199, zip 7 7 0 0 2");
    expect(session.verifiedHolderId).toBeUndefined();
    const stored = JSON.stringify(session.events) + JSON.stringify(session.transcript);
    expect(stored).not.toMatch(/Omar|Rahman|555-0199|77002|7 7 0 0 2/);
  });

  it("caller ID is scrubbed from the start", async () => {
    const session = createSession("text", "+15555550101");
    const bot = new Receptionist({ provider: new ScriptedProvider([{ text: "Hello." }, { text: "Got it." }]), repo: new InMemoryRepository(), companyName: "Harborline Insurance" });
    await bot.start(session);
    await bot.respond(session, "my number is 555-555-0101");
    expect(JSON.stringify(session.events)).not.toContain("555-555-0101");
  });
});

