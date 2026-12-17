import { describe, expect, it } from 'vitest';
import {
  ResponseStream,
  encodeDecision,
  formatSseEvent,
  outputItems,
  randomIds,
  sequentialIds,
  toResponsesUsage,
} from '../../src/codec/index.js';
import { RelayError } from '../../src/types/index.js';
import type { ModelDecision, ResponsesStreamEvent } from '../../src/types/index.js';

function decision(message: string, calls: [string, string][] = []): ModelDecision {
  return {
    message,
    toolCalls: calls.map(([name, argumentsJson]) => ({ name, argumentsJson })),
    raw: '',
    degraded: false,
  };
}

function types(events: ResponsesStreamEvent[]): string[] {
  return events.map((e) => e.type);
}

describe('encodeDecision snapshots', () => {
  it('plain text: the verified minimal sequence', () => {
    expect(encodeDecision(decision('hi there'), { ids: sequentialIds() })).toMatchInlineSnapshot(`
      [
        {
          "response": {
            "id": "resp_1",
            "status": "in_progress",
          },
          "type": "response.created",
        },
        {
          "item": {
            "content": [],
            "id": "msg_2",
            "role": "assistant",
            "status": "in_progress",
            "type": "message",
          },
          "output_index": 0,
          "type": "response.output_item.added",
        },
        {
          "content_index": 0,
          "delta": "hi there",
          "item_id": "msg_2",
          "output_index": 0,
          "type": "response.output_text.delta",
        },
        {
          "item": {
            "content": [
              {
                "annotations": [],
                "text": "hi there",
                "type": "output_text",
              },
            ],
            "id": "msg_2",
            "role": "assistant",
            "status": "completed",
            "type": "message",
          },
          "output_index": 0,
          "type": "response.output_item.done",
        },
        {
          "response": {
            "id": "resp_1",
            "status": "completed",
          },
          "type": "response.completed",
        },
      ]
    `);
  });

  it('single tool call with empty message: no message item, one function_call', () => {
    const events = encodeDecision(decision('', [['exec_command', '{"cmd":"ls"}']]), { ids: sequentialIds() });
    expect(types(events)).toEqual([
      'response.created',
      'response.output_item.added',
      'response.output_item.done',
      'response.completed',
    ]);
    expect(events[1]).toEqual({
      type: 'response.output_item.added',
      output_index: 0,
      item: {
        type: 'function_call',
        id: 'fc_2',
        call_id: 'call_3',
        name: 'exec_command',
        arguments: '',
        status: 'in_progress',
      },
    });
    expect(events[2]).toEqual({
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        type: 'function_call',
        id: 'fc_2',
        call_id: 'call_3',
        name: 'exec_command',
        arguments: '{"cmd":"ls"}',
        status: 'completed',
      },
    });
  });

  it('message plus parallel tool calls: message first, output_index increases, call_ids unique', () => {
    const events = encodeDecision(
      decision('Running two commands.', [
        ['exec_command', '{"cmd":"echo par1"}'],
        ['exec_command', '{"cmd":"echo par2"}'],
      ]),
    );
    const items = outputItems(events);
    expect(items.map((i) => i.type)).toEqual(['message', 'function_call', 'function_call']);
    const indexes = events.flatMap((e) => ('output_index' in e ? [e.output_index] : []));
    expect(indexes).toEqual([0, 0, 0, 1, 1, 2, 2]);
    const callIds = items.flatMap((i) => (i.type === 'function_call' ? [i.call_id] : []));
    expect(new Set(callIds).size).toBe(2);
    for (const id of callIds) expect(id).toMatch(/^call_[0-9a-f]{32}$/);
    const ids = items.map((i) => i.id);
    expect(new Set(ids).size).toBe(3);
  });

  it('empty decision still produces one (empty) message item so the turn ends visibly', () => {
    const events = encodeDecision(decision(''), { ids: sequentialIds() });
    expect(types(events)).toEqual([
      'response.created',
      'response.output_item.added',
      'response.output_item.done',
      'response.completed',
    ]);
    expect(outputItems(events)[0]).toMatchObject({
      type: 'message',
      content: [{ type: 'output_text', text: '' }],
    });
  });

  it('degraded decisions encode like plain text', () => {
    const events = encodeDecision({ ...decision('raw agy text'), degraded: true });
    expect(outputItems(events)).toHaveLength(1);
    expect(outputItems(events)[0]).toMatchObject({ type: 'message' });
  });

  it('carries usage on response.completed and reuses a given response id', () => {
    const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
    const events = encodeDecision(decision('x'), { responseId: 'resp_fixed', usage });
    expect(events[0]).toMatchObject({ response: { id: 'resp_fixed' } });
    expect(events.at(-1)).toEqual({
      type: 'response.completed',
      response: { id: 'resp_fixed', status: 'completed', usage },
    });
  });
});

describe('ResponseStream', () => {
  it('keepalive events are response.in_progress with the same id and can repeat', () => {
    const s = new ResponseStream({ ids: sequentialIds() });
    const created = s.created();
    const k1 = s.inProgress();
    const k2 = s.inProgress();
    expect(created).toEqual({ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } });
    expect(k1).toEqual({ type: 'response.in_progress', response: { id: 'resp_1', status: 'in_progress' } });
    expect(k2).toEqual(k1);
  });

  it('output index continues across calls', () => {
    const s = new ResponseStream({ ids: sequentialIds() });
    s.created();
    expect(s.message('a').at(-1)).toMatchObject({ output_index: 0 });
    expect(s.functionCall('f', '{}').at(-1)).toMatchObject({ output_index: 1 });
    expect(s.decision(decision('b', [['g', '{}']])).at(-1)).toMatchObject({ output_index: 3 });
  });

  it('a namespaced tool call goes out as name + namespace, as Codex 0.178 routes it', () => {
    const s = new ResponseStream({ ids: sequentialIds() });
    s.created();
    const [added, done] = s.functionCall('mcp__node_repl.js', '{"code":"1"}');
    expect(added).toMatchObject({ item: { name: 'js', namespace: 'mcp__node_repl', arguments: '' } });
    expect(done).toMatchObject({
      item: { type: 'function_call', name: 'js', namespace: 'mcp__node_repl', arguments: '{"code":"1"}' },
    });
    const [, plain] = s.functionCall('exec_command', '{}');
    expect(plain).toMatchObject({ item: { name: 'exec_command' } });
    expect((plain as { item: object }).item).not.toHaveProperty('namespace');
  });

  it('failed maps relay error codes to the codes Codex understands', () => {
    const quota = new ResponseStream({ responseId: 'r' }).failed(
      new RelayError('quota_exhausted', 'agy quota used up; resets at 18:00'),
    );
    expect(quota).toEqual({
      type: 'response.failed',
      response: {
        id: 'r',
        status: 'failed',
        error: { code: 'rate_limit_exceeded', message: 'agy quota used up; resets at 18:00' },
      },
    });
    const timeout = new ResponseStream().failed({ code: 'agy_timeout', message: 'agy took too long' });
    expect(timeout).toMatchObject({ response: { error: { code: 'server_error' } } });
    const bad = new ResponseStream().failed({ code: 'unknown_model', message: 'no such model' });
    expect(bad).toMatchObject({ response: { error: { code: 'invalid_request' } } });
  });

  it('refuses to emit after the response finished', () => {
    const done = new ResponseStream();
    done.completed();
    expect(done.isFinished).toBe(true);
    expect(() => done.inProgress()).toThrow(RelayError);
    expect(() => done.decision(decision('x'))).toThrow(/already finished/);
    const failed = new ResponseStream();
    failed.failed({ code: 'internal', message: 'boom' });
    expect(() => failed.completed()).toThrow(RelayError);
  });

  it('random ids have the expected prefixes', () => {
    expect(randomIds('resp')).toMatch(/^resp_[0-9a-f]{32}$/);
    expect(randomIds('msg')).not.toBe(randomIds('msg'));
  });
});

describe('toResponsesUsage', () => {
  it('maps agy usage, including cache and thinking tokens when present', () => {
    expect(toResponsesUsage({ input_tokens: 100, output_tokens: 20, total_tokens: 120 })).toEqual({
      input_tokens: 100,
      output_tokens: 20,
      total_tokens: 120,
    });
    expect(
      toResponsesUsage({
        input_tokens: 100,
        output_tokens: 20,
        total_tokens: 150,
        thinking_tokens: 30,
        cache_read_tokens: 40,
      }),
    ).toEqual({
      input_tokens: 100,
      output_tokens: 20,
      total_tokens: 150,
      input_tokens_details: { cached_tokens: 40 },
      output_tokens_details: { reasoning_tokens: 30 },
    });
  });
});

describe('formatSseEvent', () => {
  it('writes event and data lines and ends with a blank line', () => {
    const frame = formatSseEvent({
      type: 'response.in_progress',
      response: { id: 'r', status: 'in_progress' },
    });
    expect(frame).toBe(
      'event: response.in_progress\ndata: {"type":"response.in_progress","response":{"id":"r","status":"in_progress"}}\n\n',
    );
  });

  it('text with newlines stays on one data line', () => {
    const [, , delta] = encodeDecision(decision('line1\nline2\r\n'), { ids: sequentialIds() });
    const frame = formatSseEvent(delta as ResponsesStreamEvent);
    expect(frame.split('\n')).toHaveLength(4);
    const data = frame.split('\n')[1]?.slice('data: '.length) ?? '';
    expect((JSON.parse(data) as { delta: string }).delta).toBe('line1\nline2\r\n');
  });
});
