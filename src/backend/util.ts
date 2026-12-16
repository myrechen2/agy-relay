/** Small helpers shared by the agy backends. */

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The agy run was aborted', 'AbortError');
}

export function lastLine(text: string): string | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[lines.length - 1];
}

/** Keeps only the last `max` characters appended. */
export class TailBuffer {
  private text = '';
  constructor(private readonly max: number) {}
  append(s: string): void {
    this.text += s;
    if (this.text.length > this.max * 2) this.text = this.text.slice(-this.max);
  }
  toString(): string {
    return this.text.length > this.max ? this.text.slice(-this.max) : this.text;
  }
}
