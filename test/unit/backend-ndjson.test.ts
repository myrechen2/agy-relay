import { describe, expect, it } from 'vitest';
import { LineSplitter } from '../../src/backend/index.js';

describe('LineSplitter', () => {
  it('joins lines split across chunks and strips CR', () => {
    const s = new LineSplitter();
    expect(s.push('{"a":')).toEqual([]);
    expect(s.push('1}\r\n{"b"')).toEqual(['{"a":1}']);
    expect(s.push(':2}\n\n')).toEqual(['{"b":2}', '']);
    expect(s.end()).toEqual([]);
  });

  it('decodes multi-byte UTF-8 split between chunks', () => {
    const bytes = Buffer.from('{"t":"你好，世界"}\n', 'utf8');
    const s = new LineSplitter();
    const out = [];
    for (let i = 0; i < bytes.length; i++) out.push(...s.push(bytes.subarray(i, i + 1)));
    expect(out).toEqual(['{"t":"你好，世界"}']);
  });

  it('flushes a last line without newline on end()', () => {
    const s = new LineSplitter();
    expect(s.push('tail\r')).toEqual([]);
    expect(s.end()).toEqual(['tail']);
  });

  it('replaces an over-long line with an overflow marker and resynchronises on the next newline', () => {
    const s = new LineSplitter(10);
    expect(s.push('0123456789ABCDEF')).toEqual([]);
    expect(s.push('GHIJ\nok\n')).toEqual([{ overflowChars: 20 }, 'ok']);
    expect(s.push('short\n')).toEqual(['short']);
    expect(s.push('01234567890123\n')).toEqual([{ overflowChars: 14 }]);
  });

  it('reports an over-long unterminated line at end()', () => {
    const s = new LineSplitter(4);
    s.push('abcdefgh');
    expect(s.end()).toEqual([{ overflowChars: 8 }]);
  });
});
