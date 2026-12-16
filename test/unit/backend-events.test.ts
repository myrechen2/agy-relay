import { describe, expect, it } from 'vitest';
import { parseAgyLine } from '../../src/backend/index.js';

describe('parseAgyLine', () => {
  it('ignores blank lines and keeps non-JSON lines as unknown', () => {
    expect(parseAgyLine('   ')).toBeNull();
    expect(parseAgyLine('Loading agent...')).toEqual({ type: 'unknown', raw: 'Loading agent...' });
    expect(parseAgyLine('[1,2]')).toEqual({ type: 'unknown', raw: [1, 2] });
    expect(parseAgyLine('{"event":"command_result","x":1}')).toMatchObject({ type: 'unknown' });
  });

  it('maps a nested init event', () => {
    const ev = parseAgyLine(
      JSON.stringify({
        event: 'init',
        conversation_id: 'c1',
        init: {
          cwd: '/x',
          tools: ['view_file', { name: 'run_command' }],
          permission_mode: 'request-review',
          model: 'm',
        },
      }),
    );
    expect(ev).toMatchObject({
      type: 'init',
      conversationId: 'c1',
      tools: ['view_file', 'run_command'],
      permissionMode: 'request-review',
      model: 'm',
    });
  });

  it('accepts a flat init event', () => {
    const ev = parseAgyLine('{"event":"init","conversation_id":"c2","tools":[],"permission_mode":"plan"}');
    expect(ev).toMatchObject({ type: 'init', conversationId: 'c2', tools: [], permissionMode: 'plan' });
  });

  it('maps step_update, including tool steps', () => {
    const text = parseAgyLine(
      '{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"hi"}}',
    );
    expect(text).toMatchObject({
      type: 'step',
      stepIndex: 2,
      state: 'ACTIVE',
      stepType: 'agent_response',
      textDelta: 'hi',
    });
    const tool = parseAgyLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 3,
          state: 'ERROR',
          step_type: 'tool',
          tool_info: {
            name: 'run_command',
            parameters: { cmd: 'ls' },
            error: { type: 'denied', message: 'no' },
          },
        },
      }),
    );
    expect(tool).toMatchObject({
      type: 'step',
      stepType: 'tool',
      toolName: 'run_command',
      toolInfo: { name: 'run_command', parameters: { cmd: 'ls' }, error: { type: 'denied', message: 'no' } },
    });
  });

  it('defaults missing step fields', () => {
    expect(parseAgyLine('{"event":"step_update","step_update":{}}')).toMatchObject({
      type: 'step',
      stepIndex: -1,
      state: 'UNKNOWN',
      stepType: 'unknown',
    });
  });

  it('maps a result with usage, structured output and denied actions', () => {
    const ev = parseAgyLine(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'c1',
          status: 'SUCCESS',
          response: 'ok',
          structured_output: { message: 'm', tool_calls: [] },
          denied_actions: [{ action: 'write_to_file', display_name: 'Write' }, 'run_command'],
          usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 2 },
          duration_seconds: 3.5,
          num_turns: 1,
        },
      }),
    );
    expect(ev).toEqual({
      type: 'result',
      result: {
        conversationId: 'c1',
        status: 'SUCCESS',
        response: 'ok',
        structuredOutput: { message: 'm', tool_calls: [] },
        deniedActions: [{ action: 'write_to_file', display_name: 'Write' }, { action: 'run_command' }],
        usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 2, total_tokens: 17 },
        durationSeconds: 3.5,
        exitCode: null,
      },
    });
  });

  it('maps an ERROR result and an object error', () => {
    expect(parseAgyLine('{"event":"result","result":{"status":"ERROR","error":"quota"}}')).toMatchObject({
      type: 'result',
      result: { status: 'ERROR', error: 'quota', response: '', conversationId: '' },
    });
    expect(
      parseAgyLine('{"event":"result","result":{"status":"ERROR","error":{"message":"bad"}}}'),
    ).toMatchObject({
      result: { error: 'bad' },
    });
  });
});
