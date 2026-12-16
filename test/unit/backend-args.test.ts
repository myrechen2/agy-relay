import { describe, expect, it } from 'vitest';
import { assertSafeArgs, buildRunArgs, stdinLineFor } from '../../src/backend/index.js';
import { RelayError } from '../../src/types/index.js';
import type { AgyRunSpec } from '../../src/types/index.js';

const spec = (over: Partial<AgyRunSpec> = {}): AgyRunSpec => ({
  prompt: 'p',
  cwd: '/iso',
  mode: 'plan',
  sandbox: true,
  timeoutMs: 1000,
  signal: new AbortController().signal,
  ...over,
});

describe('buildRunArgs', () => {
  it('builds the ADR-001 command line with plan mode and no prompt flag (I12)', () => {
    const args = buildRunArgs(
      spec({
        model: 'gemini-x',
        effort: 'high',
        settingsPath: '/iso/settings.json',
        jsonSchemaPath: '/iso/contract.schema.json',
      }),
    );
    expect(args).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--mode',
      'plan',
      '--sandbox',
      '--model',
      'gemini-x',
      '--effort',
      'high',
      '--settings',
      '/iso/settings.json',
      '--json-schema',
      '/iso/contract.schema.json',
    ]);
    expect(args).not.toContain('-p');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args.join(' ')).not.toContain('p\n');
  });

  it('omits optional flags and --mode for mode "default"', () => {
    const args = buildRunArgs(spec({ mode: 'default', sandbox: false }));
    expect(args).toEqual(['--input-format', 'stream-json', '--output-format', 'stream-json']);
  });

  it('passes --conversation for P2 resumes', () => {
    expect(buildRunArgs(spec({ conversationId: 'abc' })).slice(-2)).toEqual(['--conversation', 'abc']);
  });

  it('appends safe extra args', () => {
    expect(buildRunArgs(spec(), ['--log-file', '/tmp/agy.log']).slice(-2)).toEqual([
      '--log-file',
      '/tmp/agy.log',
    ]);
  });

  it.each([
    ['-p'],
    ['--print'],
    ['-print'],
    ['--dangerously-skip-permissions'],
    ['--add-dir=/repo'],
    ['-c'],
    ['--disable-slash-commands'],
  ])('refuses the forbidden extra arg %s', (flag) => {
    expect(() => buildRunArgs(spec(), [flag])).toThrow(RelayError);
  });

  it.each([['--mode'], ['--mode=auto'], ['--output-format'], ['--json-schema'], ['-model']])(
    'refuses extra args that override the spec: %s',
    (flag) => {
      expect(() => buildRunArgs(spec(), [flag, 'x'])).toThrow(/must not set/);
    },
  );

  it('refuses values that would be read as flags or contain line breaks', () => {
    expect(() => buildRunArgs(spec({ model: '--dangerously-skip-permissions' }))).toThrow(RelayError);
    expect(() => buildRunArgs(spec({ model: 'a\nb' }))).toThrow(RelayError);
    expect(() => buildRunArgs(spec({ effort: 'ultra' as never }))).toThrow(RelayError);
  });
});

describe('assertSafeArgs', () => {
  it('lets values through and stops flags', () => {
    expect(() => assertSafeArgs(['models'])).not.toThrow();
    expect(() => assertSafeArgs(['-', '--', 'p'])).not.toThrow();
    expect(() => assertSafeArgs(['--prompt-interactive'])).toThrow(RelayError);
  });
});

describe('stdinLineFor', () => {
  it('is one JSON line in the stream-json user shape, keeping non-ASCII text and newlines', () => {
    const prompt = 'line 1\nline 2 "quoted" 你好  ';
    const l = stdinLineFor(prompt);
    expect(l.endsWith('\n')).toBe(true);
    expect(l.slice(0, -1)).not.toContain('\n');
    expect(JSON.parse(l)).toEqual({ event: 'user', message: { content: prompt } });
  });

  it('never lets the prompt start with "/" (slash commands stay enabled for plan mode)', () => {
    const content = (JSON.parse(stdinLineFor('  /plan do things')) as { message: { content: string } })
      .message.content;
    expect(content.trimStart().startsWith('/')).toBe(false);
    expect(content).toContain('/plan do things');
  });
});

describe('backend argv vs guard', () => {
  it('buildRunArgs contains every flag guardArgs asks for and passes assertSafeAgyArgs', async () => {
    const { guardArgs, assertSafeAgyArgs } = await import('../../src/guard/index.js');
    const spec = {
      prompt: 'x',
      cwd: '/tmp/ws/s',
      mode: 'plan' as const,
      sandbox: true,
      settingsPath: '/tmp/ws/s/relay-settings.json',
      jsonSchemaPath: '/tmp/ws/s/contract.schema.json',
      timeoutMs: 1000,
      signal: new AbortController().signal,
    };
    const argv = buildRunArgs(spec);
    const g = guardArgs(spec);
    for (let i = 0; i < g.length; i++) {
      const flag = g[i]!;
      if (!flag.startsWith('--')) continue;
      const at = argv.indexOf(flag);
      expect(at, flag).toBeGreaterThanOrEqual(0);
      const value = g[i + 1];
      if (value !== undefined && !value.startsWith('--')) expect(argv[at + 1]).toBe(value);
    }
    expect(() => assertSafeAgyArgs(argv)).not.toThrow();
  });
});
