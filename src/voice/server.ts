import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { ServerMessage } from "./types.js";

export interface CallHandle {
  start(): Promise<void>;
  audio(chunk: Uint8Array): void;
  hangup(): void;
}

// Only these files are ever served; no URL path reaches the filesystem.
const FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "voice.html", type: "text/html; charset=utf-8" },
  "/mic-worklet.js": { file: "mic-worklet.js", type: "text/javascript; charset=utf-8" },
};

const MAX_TEXT_FRAME = 1024;

export function createVoiceServer(opts: {
  newCall: (send: (msg: ServerMessage | Uint8Array) => void) => CallHandle;
  publicDir: string;
}): http.Server {
  const server = http.createServer(async (req, res) => {
    const pathname = (req.url ?? "").split("?")[0] ?? "";
    const entry = req.method === "GET" ? FILES[pathname] : undefined;
    if (!entry) {
      res.writeHead(404).end("Not found");
      return;
    }
    try {
      const body = await readFile(path.join(opts.publicDir, entry.file));
      res.writeHead(200, { "Content-Type": entry.type, "Cache-Control": "no-store" }).end(body);
    } catch {
      res.writeHead(404).end("Not found");
    }
  });

  const wss = new WebSocketServer({
    server,
    path: "/call",
    maxPayload: 64 * 1024,
    // shortcut: localhost-only for Phase 2 (Origin must be absent or match Host), add an allowlist + auth before public deploy.
    verifyClient: ({ origin, req }: { origin: string; req: http.IncomingMessage }) => {
      if (!origin) return true;
      try {
        return new URL(origin).host === req.headers.host;
      } catch {
        return false;
      }
    },
  });

  wss.on("connection", (ws: WebSocket) => {
    const send = (msg: ServerMessage | Uint8Array) => {
      if (ws.readyState !== ws.OPEN) return;
      if (msg instanceof Uint8Array) ws.send(msg, { binary: true });
      else {
        ws.send(JSON.stringify(msg));
        // The browser closes once the goodbye has played; this only cleans up a client that never does.
        if (msg.type === "ended") setTimeout(() => ws.close(), 30_000).unref();
      }
    };
    let call: CallHandle;
    try {
      call = opts.newCall(send);
    } catch {
      console.error("call setup failed");
      ws.close();
      return;
    }
    let hungUp = false;
    const hangup = () => {
      if (hungUp) return;
      hungUp = true;
      call.hangup();
    };

    call.start().catch((err) => {
      console.error("call failed to start:", err instanceof Error ? err.message : "unknown error");
      hangup();
      ws.close();
    });

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const buf = data as Buffer; // ws default binaryType is nodebuffer; fragments are reassembled
        call.audio(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
        return;
      }
      const buf = data as Buffer;
      if (buf.length > MAX_TEXT_FRAME) return;
      try {
        if (JSON.parse(buf.toString())?.type === "hangup") {
          hangup();
          ws.close();
        }
      } catch {
        // invalid JSON ignored
      }
    });
    ws.on("close", hangup);
    ws.on("error", hangup);
  });

  server.on("close", () => wss.close());
  return server;
}
