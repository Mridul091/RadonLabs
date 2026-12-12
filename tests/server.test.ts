import { afterEach, describe, expect, it } from "vitest";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import WebSocket from "ws";
import { createVoiceServer, type CallHandle } from "../src/voice/server.js";
import type { ServerMessage } from "../src/voice/types.js";

const publicDir = path.resolve(import.meta.dirname, "../public");
let server: http.Server;
let sockets: WebSocket[] = [];

interface Fake { events: string[]; audio: Uint8Array[]; send?: (m: ServerMessage | Uint8Array) => void }

async function boot(fake: Fake) {
  server = createVoiceServer({
    publicDir,
    newCall: (send) => {
      fake.send = send;
      const h: CallHandle = {
        start: async () => { fake.events.push("start"); },
        audio: (c) => { fake.audio.push(c); },
        hangup: () => { fake.events.push("hangup"); },
      };
      return h;
    },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

const open = (url: string, headers?: Record<string, string>) =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    sockets.push(ws);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
    ws.once("unexpected-response", () => reject(new Error("rejected")));
  });

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};

afterEach(async () => {
  sockets.forEach((s) => s.terminate());
  sockets = [];
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

describe("voice server", () => {
  it("serves the page and 404s everything else", async () => {
    const port = await boot({ events: [], audio: [] });
    const ok = await fetch(`http://127.0.0.1:${port}/`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("text/html");
    expect((await fetch(`http://127.0.0.1:${port}/mic-worklet.js`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/etc/passwd`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/..%2f..%2fpackage.json`)).status).toBe(404);
  });

  it("starts the call, relays audio in and messages out", async () => {
    const fake: Fake = { events: [], audio: [] };
    const port = await boot(fake);
    const ws = await open(`ws://127.0.0.1:${port}/call`);
    await until(() => fake.events.includes("start"));

    ws.send(new Uint8Array([1, 2, 3, 4]));
    await until(() => fake.audio.length === 1);
    expect([...fake.audio[0]!]).toEqual([1, 2, 3, 4]);

    const got: { data: string; binary: boolean }[] = [];
    ws.on("message", (d, binary) => got.push({ data: d.toString(), binary }));
    fake.send!({ type: "caption", role: "agent", text: "Hi", final: true });
    fake.send!(new Uint8Array([9, 9]));
    await until(() => got.length === 2);
    expect(JSON.parse(got[0]!.data)).toEqual({ type: "caption", role: "agent", text: "Hi", final: true });
    expect(got[1]!.binary).toBe(true);
  });

  it("hangup text frame hangs up; junk text is ignored", async () => {
    const fake: Fake = { events: [], audio: [] };
    const port = await boot(fake);
    const ws = await open(`ws://127.0.0.1:${port}/call`);
    await until(() => fake.events.includes("start"));
    ws.send("not json");
    ws.send(JSON.stringify({ type: "other" }));
    ws.send(JSON.stringify({ type: "hangup" }));
    await until(() => fake.events.includes("hangup"));
    expect(fake.events.filter((e) => e === "hangup")).toHaveLength(1);
  });

  it("hangs up when the client disconnects", async () => {
    const fake: Fake = { events: [], audio: [] };
    const port = await boot(fake);
    const ws = await open(`ws://127.0.0.1:${port}/call`);
    await until(() => fake.events.includes("start"));
    ws.terminate();
    await until(() => fake.events.includes("hangup"));
  });

  it("rejects a foreign Origin", async () => {
    const port = await boot({ events: [], audio: [] });
    await expect(open(`ws://127.0.0.1:${port}/call`, { Origin: "http://evil.example" })).rejects.toThrow();
    await expect(open(`ws://127.0.0.1:${port}/call`, { Origin: `http://127.0.0.1:${port}` })).resolves.toBeDefined();
  });
});
