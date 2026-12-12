// Splits streamed model text into sentences so TTS can start before the reply is complete.
// shortcut: abbreviations like "Dr." or "St. " split early (just a slightly choppy pause); upgrade if it sounds wrong.
const BOUNDARY = /[.!?](?=\s)|\n/;

export class SentenceBuffer {
  private buf = "";

  /** Add streamed text; returns the sentences completed by it. */
  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    for (let m = BOUNDARY.exec(this.buf); m; m = BOUNDARY.exec(this.buf)) {
      const end = m.index + m[0].length;
      const s = this.buf.slice(0, end).trim();
      this.buf = this.buf.slice(end);
      if (s) out.push(s);
    }
    return out;
  }

  /** The unfinished tail, if any. */
  flush(): string[] {
    const s = this.buf.trim();
    this.buf = "";
    return s ? [s] : [];
  }
}
