import { describe, expect, it } from 'vitest';
import { assertSafeAgyArgs, buildSettings, findForbiddenArgs, guardArgs } from '../../../src/guard/index.js';

describe('guardArgs', () => {
  it('builds plan + sandbox + settings + disabled slash commands', () => {
    expect(guardArgs({ mode: 'plan', sandbox: true, settingsPath: '/ws/s/relay-settings.json' })).toEqual([
      '--mode',
      'plan',
      '--sandbox',
      '--settings',
      '/ws/s/relay-settings.json',
      '--disable-slash-commands',
    ]);
  });

  it('omits --mode for "default" (agy has no such mode) and --sandbox when off', () => {
    expect(guardArgs({ mode: 'default', sandbox: false })).toEqual(['--disable-slash-commands']);
  });

  it('never emits a forbidden flag', () => {
    expect(() =>
      assertSafeAgyArgs(guardArgs({ mode: 'plan', sandbox: true, settingsPath: 'x' })),
    ).not.toThrow();
  });
});

describe('findForbiddenArgs', () => {
  it.each([
    '--dangerously-skip-permissions',
    '-p',
    '--print',
    '--prompt',
    '--add-dir',
    '--add-dir=C:\\repo',
    '--remote-agent',
    '--continue',
  ])('rejects %s', (arg) => {
    expect(findForbiddenArgs(['--model', 'x', arg])).toHaveLength(1);
    expect(() => assertSafeAgyArgs([arg])).toThrow(/refusing/);
  });

  it('accepts the transport flags the backend needs', () => {
    expect(
      findForbiddenArgs([
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--model',
        'm',
        '--effort',
        'high',
        '--json-schema',
        'schema.json',
        '--conversation',
        'abc',
      ]),
    ).toEqual([]);
  });

  it('in extraArgs also rejects flags the guard owns', () => {
    expect(findForbiddenArgs(['--mode', 'auto'], { extra: true })).toHaveLength(1);
    expect(findForbiddenArgs(['--settings={}'], { extra: true })).toHaveLength(1);
    expect(findForbiddenArgs(['--mode', 'auto'])).toEqual([]);
  });
});

describe('buildSettings', () => {
  it('writes agentMode plan in plan mode', () => {
    expect(buildSettings('plan')).toEqual({ agentMode: 'plan' });
  });

  it('cannot be loosened by extra settings in plan mode', () => {
    expect(buildSettings('plan', { agentMode: 'auto' })).toEqual({ agentMode: 'plan' });
  });

  it('writes nothing in default mode', () => {
    expect(buildSettings('default')).toEqual({});
  });

  it('refuses keys the spike has not verified, because agy exits on unknown keys', () => {
    expect(() => buildSettings('plan', { mcpServers: {} })).toThrow(/mcpServers/);
  });
});
