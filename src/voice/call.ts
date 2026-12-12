// One browser call: mic -> STT -> Receptionist -> sentence-by-sentence TTS -> speaker, with barge-in.
import type { Receptionist } from "../agent/receptionist.js";
import type { CallSession } from "../agent/session.js";
import { recordEvent, recordTurn, redactForLog } from "../agent/transcript.js";
import { SentenceBuffer } from "./sentences.js";
import type { ListenStream, ServerMessage, SpeechProvider } from "./types.js";

export interface VoiceCallDeps {
  receptionist: Receptionist;
  speech: SpeechProvider;
  session: CallSession; // created by the caller with channel "browser_voice"
  send: (msg: ServerMessage | Uint8Array) => void; // Uint8Array = audio frame
  log?: (line: string) => void; // every line goes through redactForLog
}

interface Turn {
  ac: AbortController;
  /** Sentences handed to TTS so far. */
  sent: string[];
  queue: Promise<void>;
  /** Set when the caller stopped talking; cleared once the first audio is sent. */
  t0?: number;
  done: Promise<void>;
}

export class VoiceCall {
  private readonly session: CallSession;
  private listenStream?: ListenStream;
  private turn?: Turn;
  private pending: string[] = []; // settled caller text since the last utterance end
  private hungUp = false;
  private finished = false;

  constructor(private readonly deps: VoiceCallDeps) {
    this.session = deps.session;
  }

  async start(): Promise<void> {
    this.listenStream = this.deps.speech.listen({
      onTranscript: (text, isFinal) => this.guard(() => this.onTranscript(text, isFinal)),
      onUtteranceEnd: () => this.guard(() => this.onUtteranceEnd()),
      onError: (e) => {
        this.logLine(`speech error: ${redactForLog(this.session, e)}`);
        this.hangup();
      },
    });
    await this.runTurn((opts) => this.deps.receptionist.start(this.session, opts));
  }

  audio(chunk: Uint8Array): void {
    if (this.hungUp || this.finished) return;
    this.guard(() => this.listenStream?.send(chunk));
  }

  /** Settles once the turn running at hangup has wound down (its last trace events are recorded). */
  closed: Promise<void> = Promise.resolve();

  hangup(): void {
    if (this.hungUp) return;
    this.hungUp = true;
    this.closed = this.turn?.done ?? Promise.resolve();
    this.turn?.ac.abort();
    this.turn = undefined;
    this.closeListen();
    this.session.outcome ??= "abandoned";
    this.session.endedAt ??= new Date().toISOString();
    this.session.ended = true;
    this.logLine(`call ended: outcome=${this.session.outcome} latency ms=[${(this.session.turnLatenciesMs ?? []).join(", ")}]`);
  }

  private onTranscript(text: string, isFinal: boolean): void {
    if (this.hungUp || this.finished || !text.trim()) return;
    // A lone interim word is often a cough, noise or echo: wait for a settled word or two interim words.
    // shortcut: a settled noise word still interrupts with nothing to resume; upgrade with VAD/echo detection if it happens.
    if (isFinal || text.trim().split(/\s+/).length >= 2) this.interrupt();
    if (isFinal) this.pending.push(text.trim());
    this.emit({ type: "caption", role: "caller", text: text.trim(), final: false });
  }

  private onUtteranceEnd(): void {
    if (this.hungUp || this.finished) return;
    const text = this.pending.join(" ");
    this.pending = [];
    if (!text) return;
    const t0 = Date.now();
    this.emit({ type: "caption", role: "caller", text, final: true });
    void this.runTurn((opts) => this.deps.receptionist.respond(this.session, text, opts), t0);
  }

  /** Barge-in: stop the active agent turn (model and audio) and remember what was heard. */
  private interrupt(): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = undefined;
    turn.ac.abort();
    this.emit({ type: "clear" });
    // shortcut: "heard" = sentences sent to TTS, not the real playback position; upgrade when the browser reports playback progress.
    if (turn.sent.length > 0) this.session.heardBeforeInterrupt = turn.sent.join(" "); // keep an earlier note if nothing was said
    recordTurn(this.session, "system", "agent interrupted");
    recordEvent(this.session, "barge_in", { heard: turn.sent.join(" ") });
  }

  private runTurn(run: (opts: { signal: AbortSignal; onTextDelta: (d: string) => void }) => Promise<string>, t0?: number): Promise<void> {
    this.interrupt();
    const ac = new AbortController();
    const buf = new SentenceBuffer();
    const turn: Turn = { ac, sent: [], queue: Promise.resolve(), t0, done: Promise.resolve() };
    const say = (sentences: string[]): void => {
      for (const s of sentences) turn.queue = turn.queue.then(() => this.speakOne(turn, s));
    };
    this.turn = turn;
    turn.done = run({ signal: ac.signal, onTextDelta: (d) => say(buf.push(d)) })
      .catch((e) => this.logLine(`turn error: ${redactForLog(this.session, e)}`))
      .then(() => say(buf.flush()))
      .then(() => turn.queue)
      .then(() => {
        if (this.turn === turn) this.turn = undefined;
        if (this.session.ended) this.finishCall();
      })
      .catch((e) => this.logLine(`turn error: ${redactForLog(this.session, e)}`));
    return turn.done;
  }

  private async speakOne(turn: Turn, sentence: string): Promise<void> {
    if (turn.ac.signal.aborted) return;
    turn.sent.push(sentence);
    this.emit({ type: "caption", role: "agent", text: sentence, final: true });
    try {
      for await (const chunk of this.deps.speech.speak(sentence, turn.ac.signal)) {
        if (turn.ac.signal.aborted) return;
        if (turn.t0 !== undefined) {
          const ms = Date.now() - turn.t0;
          turn.t0 = undefined;
          (this.session.turnLatenciesMs ??= []).push(ms);
          recordEvent(this.session, "first_audio", { msSinceCallerStopped: ms });
          this.logLine(`turn latency ${ms}ms`);
        }
        this.emit(chunk);
      }
    } catch (e) {
      this.logLine(`speech error: ${redactForLog(this.session, e)}`);
    }
  }

  /** The agent ended the call (goodbye/transfer) and its audio is out. */
  private finishCall(): void {
    if (this.finished || this.hungUp) return;
    this.finished = true;
    this.emit({ type: "ended" });
    this.closeListen();
  }

  private closeListen(): void {
    const stream = this.listenStream;
    this.listenStream = undefined;
    this.guard(() => stream?.close());
  }

  private emit(msg: ServerMessage | Uint8Array): void {
    if (this.hungUp) return;
    this.guard(() => this.deps.send(msg));
  }

  private logLine(line: string): void {
    try {
      (this.deps.log ?? console.log)(redactForLog(this.session, line));
    } catch {
      // logging must never break the call
    }
  }

  /** Run an event handler body; never throw out of it. */
  private guard(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.logLine(`voice error: ${redactForLog(this.session, e)}`);
    }
  }
}
