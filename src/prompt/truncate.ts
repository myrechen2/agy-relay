/** Byte-budgeted truncation that keeps the head and the tail of a text and never splits a character. */

const encoder = new TextEncoder();

export function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

/** Length in UTF-8 bytes of one code point. */
function cpBytes(cp: number): number {
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

/** Longest prefix of `text` that fits in `budget` bytes. */
function headWithin(text: string, budget: number): string {
  let used = 0;
  let end = 0;
  for (const ch of text) {
    const b = cpBytes(ch.codePointAt(0) ?? 0);
    if (used + b > budget) break;
    used += b;
    end += ch.length;
  }
  return text.slice(0, end);
}

/** Longest suffix of `text` that fits in `budget` bytes. */
function tailWithin(text: string, budget: number): string {
  const chars = Array.from(text);
  let used = 0;
  let start = chars.length;
  for (let i = chars.length - 1; i >= 0; i--) {
    const b = cpBytes(chars[i]!.codePointAt(0) ?? 0);
    if (used + b > budget) break;
    used += b;
    start = i;
  }
  return chars.slice(start).join('');
}

/**
 * Returns `text` unchanged if it fits in `maxBytes` (UTF-8). Otherwise keeps roughly half of the
 * budget from the start and half from the end, with a marker saying how much was removed.
 * `maxBytes <= 0` disables truncation.
 */
export function truncateMiddle(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return text;
  const total = utf8Bytes(text);
  if (total <= maxBytes) return text;
  // The marker's own length depends on the number in it; reserve a generous fixed size.
  const reserve = 64;
  const budget = Math.max(0, maxBytes - reserve);
  const head = headWithin(text, Math.ceil(budget / 2));
  const tail = tailWithin(text, Math.floor(budget / 2));
  const removed = total - utf8Bytes(head) - utf8Bytes(tail);
  return `${head}\n…[relay truncated ${removed} bytes]…\n${tail}`;
}
