/** Splits a byte stream into lines: UTF-8 safe across chunk boundaries, tolerant of CRLF, bounded in size. */
import { StringDecoder } from 'node:string_decoder';

/** Emitted instead of a line that grew past the limit; the rest of that line is discarded. */
export interface LineOverflow {
  overflowChars: number;
}

export type SplitItem = string | LineOverflow;

export const DEFAULT_MAX_LINE_CHARS = 10 * 1024 * 1024;

export class LineSplitter {
  private readonly decoder = new StringDecoder('utf8');
  private buf = '';
  /** > 0 while skipping the remainder of an over-long line; counts what was dropped. */
  private dropping = 0;

  constructor(private readonly maxLineChars = DEFAULT_MAX_LINE_CHARS) {}

  push(chunk: Buffer | string): SplitItem[] {
    return this.take(typeof chunk === 'string' ? chunk : this.decoder.write(chunk));
  }

  /** Flushes a final line that had no trailing newline. */
  end(): SplitItem[] {
    const out = this.take(this.decoder.end());
    if (this.dropping > 0) {
      out.push({ overflowChars: this.dropping + this.buf.length });
    } else {
      const last = stripCr(this.buf);
      if (last !== '') out.push(last);
    }
    this.buf = '';
    this.dropping = 0;
    return out;
  }

  private take(text: string): SplitItem[] {
    const out: SplitItem[] = [];
    let start = 0;
    for (;;) {
      const nl = text.indexOf('\n', start);
      if (nl < 0) break;
      const piece = text.slice(start, nl);
      start = nl + 1;
      if (this.dropping > 0) {
        out.push({ overflowChars: this.dropping + this.buf.length + piece.length });
        this.dropping = 0;
        this.buf = '';
        continue;
      }
      const line = stripCr(this.buf + piece);
      this.buf = '';
      if (line.length > this.maxLineChars) out.push({ overflowChars: line.length });
      else out.push(line);
    }
    const rest = text.slice(start);
    if (this.dropping > 0) {
      this.dropping += rest.length;
    } else {
      this.buf += rest;
      if (this.buf.length > this.maxLineChars) {
        this.dropping = this.buf.length;
        this.buf = '';
      }
    }
    return out;
  }
}

function stripCr(s: string): string {
  return s.endsWith('\r') ? s.slice(0, -1) : s;
}
