import { describe, expect, it } from 'vitest';
import { decodeResponsesRequest } from '../../src/codec/index.js';
import { DEFAULT_TOOL_ALLOWLIST, RelayError } from '../../src/types/index.js';
import type { CanonicalItem } from '../../src/types/index.js';
import { listCodexFixtures, loadCodexFixture } from '../kit/fixtures.js';

function decodeFixture(name: string, toolAllow: readonly string[] | null = DEFAULT_TOOL_ALLOWLIST) {
  const f = loadCodexFixture(name);
  const opts = toolAllow ? { headers: f.headers, toolAllow } : { headers: f.headers };
  return { fixture: f, ...decodeResponsesRequest(f.body, opts) };
}

function kinds(turns: CanonicalItem[]): string[] {
  return turns.map((t) => t.kind);
}

function minimal(extra: Record<string, unknown> = {}) {
  return { model: 'm', stream: true, input: [], ...extra };
}

describe('decodeResponsesRequest on real Codex 0.178.0 traffic', () => {
  it.each(listCodexFixtures())('%s decodes without warnings except web_search', (name) => {
    const { request, warnings, fixture } = decodeFixture(name);
    expect(request.sessionKey).toBe(fixture.body.prompt_cache_key);
    expect(request.model).toBe('agy-gemini');
    expect(request.allowParallel).toBe(true);
    expect(request.effort).toBeUndefined();
    expect(request.turnId).toBe((fixture.body.client_metadata as { turn_id: string }).turn_id);
    expect(warnings.map((w) => w.code)).toEqual(['ignored_tool']);
    expect(warnings[0]?.message).toContain('web_search');
  });

  it('first turn: developer messages become systemTexts, user messages become turns', () => {
    const { request, fixture } = decodeFixture('01-first-turn-request.json');
    expect(request.systemTexts).toHaveLength(2);
    const dev = fixture.body.input[0] as { content: { text: string }[] };
    expect(request.systemTexts[0]).toBe(dev.content[0]?.text);
    // The second developer message has two parts; both survive, in order.
    expect(request.systemTexts[1]).toContain('\n\n');
    expect(kinds(request.turns)).toEqual(['user', 'user']);
    expect(request.turns[0]).toMatchObject({ kind: 'user', parts: [{ type: 'text' }] });
    const first = request.turns[0] as { parts: { text: string }[] };
    expect(first.parts[0]?.text).toContain('<environment_context>');
  });

  it('default allowlist keeps only the top-level tools Codex offered', () => {
    const { request } = decodeFixture('01-first-turn-request.json');
    expect(request.tools.map((t) => t.name)).toEqual(['exec_command', 'write_stdin', 'view_image']);
    const exec = request.tools[0];
    expect(exec?.description).not.toBe('');
    expect(exec?.parameters).toMatchObject({ type: 'object' });
    expect((exec?.parameters as { required?: string[] }).required).toContain('cmd');
  });

  it('without an allowlist, namespace tools are flattened to ns.fn and web_search is dropped', () => {
    const { request } = decodeFixture('01-first-turn-request.json', null);
    const names = request.tools.map((t) => t.name);
    expect(names).toContain('list_agent_models');
    expect(names).toContain('message_user.request_user_input');
    expect(names).toContain('multi_agent_v1.spawn_agent');
    expect(names).toContain('goals.update_goal');
    expect(names).not.toContain('web_search');
    expect(names).toHaveLength(4 + 1 + 5 + 3);
  });

  it('tool round trip: function_call then function_call_output with a string output', () => {
    const { request } = decodeFixture('03-tool-turn-request-2-with-function_call_output.json');
    expect(kinds(request.turns)).toEqual(['user', 'user', 'tool_call', 'tool_result']);
    expect(request.turns[2]).toEqual({
      kind: 'tool_call',
      callId: 'call_1',
      name: 'exec_command',
      argumentsJson: '{"cmd":"echo hi-from-tool"}',
    });
    const result = request.turns[3];
    expect(result).toMatchObject({ kind: 'tool_result', callId: 'call_1' });
    const parts = (result as { parts: { type: string; text: string }[] }).parts;
    expect(parts).toHaveLength(1);
    expect(parts[0]?.text).toContain('hi-from-tool');
  });

  it('parallel calls keep Codex order: both calls, then both outputs', () => {
    const { request } = decodeFixture('04-parallel-tool-calls-followup.json');
    const tail = request.turns.slice(-4).map((t) => ('callId' in t ? `${t.kind}:${t.callId}` : t.kind));
    expect(tail).toEqual([
      'tool_call:call_1',
      'tool_call:call_2',
      'tool_result:call_1',
      'tool_result:call_2',
    ]);
  });

  it('view_image output array becomes an image part with the decoded mime and base64', () => {
    const { request } = decodeFixture('05-view_image-followup-with-input_image.json');
    const result = request.turns.at(-1);
    expect(result?.kind).toBe('tool_result');
    const parts = (result as { parts: { type: string; mime: string; dataBase64: string }[] }).parts;
    expect(parts).toHaveLength(1);
    expect(parts[0]?.type).toBe('image');
    expect(parts[0]?.mime).toBe('image/png');
    expect(
      Buffer.from(parts[0]?.dataBase64 ?? '', 'base64')
        .subarray(1, 4)
        .toString('ascii'),
    ).toBe('PNG');
  });
});

describe('decodeResponsesRequest edge cases', () => {
  it('rejects non-streaming, missing model and malformed bodies', () => {
    const bad: unknown[] = [
      null,
      [],
      'x',
      { stream: true, input: [] },
      { model: 'm', input: [] },
      { model: 'm', stream: false, input: [] },
      { model: 'm', stream: true },
      { model: 'm', stream: true, input: 42 },
      minimal({ input: [42] }),
      minimal({ input: [{ type: 'function_call', name: 'x' }] }),
      minimal({ input: [{ type: 'function_call_output', output: 'x' }] }),
      minimal({ input: [{ type: 'message', role: 'user', content: 5 }] }),
      minimal({ tools: {} }),
    ];
    for (const body of bad) {
      let err: unknown;
      try {
        decodeResponsesRequest(body);
      } catch (e) {
        err = e;
      }
      expect(err, JSON.stringify(body)).toBeInstanceOf(RelayError);
      expect((err as RelayError).code).toBe('bad_request');
    }
  });

  it('session key falls back to the session-id header (any case), then to the fallback', () => {
    const viaHeader = decodeResponsesRequest(minimal(), { headers: { 'Session-Id': 'sess-h' } });
    expect(viaHeader.request.sessionKey).toBe('sess-h');
    const viaArrayHeader = decodeResponsesRequest(minimal(), { headers: { 'session-id': ['sess-a', 'x'] } });
    expect(viaArrayHeader.request.sessionKey).toBe('sess-a');
    const viaFallback = decodeResponsesRequest(minimal(), { fallbackSessionKey: () => 'fb' });
    expect(viaFallback.request.sessionKey).toBe('fb');
    const random = decodeResponsesRequest(minimal());
    expect(random.request.sessionKey).toMatch(/^[0-9a-f-]{36}$/);
    const body = decodeResponsesRequest(minimal({ prompt_cache_key: 'pck' }), {
      headers: { 'session-id': 'h' },
    });
    expect(body.request.sessionKey).toBe('pck');
  });

  it('turn id comes from client_metadata, else from x-codex-turn-metadata', () => {
    const meta = JSON.stringify({ turn_id: 't-header' });
    expect(
      decodeResponsesRequest(minimal(), { headers: { 'x-codex-turn-metadata': meta } }).request.turnId,
    ).toBe('t-header');
    expect(
      decodeResponsesRequest(minimal(), { headers: { 'x-codex-turn-metadata': '{not json' } }).request.turnId,
    ).toBeUndefined();
    expect(decodeResponsesRequest(minimal()).request).not.toHaveProperty('turnId');
  });

  it('instructions come first in systemTexts; system role counts as developer', () => {
    const { request } = decodeResponsesRequest(
      minimal({
        instructions: 'be brief',
        input: [
          { type: 'message', role: 'system', content: 'sys' },
          { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'dev' }] },
        ],
      }),
    );
    expect(request.systemTexts).toEqual(['be brief', 'sys', 'dev']);
    expect(request.turns).toEqual([]);
  });

  it('handles string input, easy messages without type, and assistant history', () => {
    expect(decodeResponsesRequest(minimal({ input: 'hello' })).request.turns).toEqual([
      { kind: 'user', parts: [{ type: 'text', text: 'hello' }] },
    ]);
    const { request } = decodeResponsesRequest(
      minimal({
        input: [
          { role: 'user', content: 'q' },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'a', annotations: [] }],
          },
          { type: 'message', role: 'assistant', content: [] },
          { type: 'message', role: 'user', content: '' },
        ],
      }),
    );
    expect(request.turns).toEqual([
      { kind: 'user', parts: [{ type: 'text', text: 'q' }] },
      { kind: 'assistant', text: 'a' },
    ]);
  });

  it('ignores reasoning silently and reports other unknown items and content', () => {
    const { request, warnings } = decodeResponsesRequest(
      minimal({
        input: [
          { type: 'reasoning', summary: [] },
          { type: 'custom_tool_call', name: 'apply_patch' },
          { type: 'message', role: 'tool', content: 'x' },
          { type: 'message', role: 'user', content: [{ type: 'input_file', file_id: 'f' }, 'junk'] },
        ],
      }),
    );
    expect(request.turns).toEqual([]);
    expect(warnings.map((w) => w.code)).toEqual([
      'ignored_item',
      'ignored_item',
      'ignored_content',
      'ignored_content',
    ]);
  });

  it('keeps namespaced calls as ns.fn and normalizes arguments', () => {
    const { request, warnings } = decodeResponsesRequest(
      minimal({
        input: [
          {
            type: 'function_call',
            call_id: 'c1',
            name: 'spawn_agent',
            namespace: 'multi_agent_v1',
            arguments: '{}',
          },
          { type: 'function_call', call_id: 'c2', name: 'f', arguments: '' },
          { type: 'function_call', call_id: 'c3', name: 'f' },
          { type: 'function_call', call_id: 'c4', name: 'f', arguments: { a: 1 } },
          { type: 'function_call', call_id: 'c5', name: 'f', arguments: '{oops' },
        ],
      }),
    );
    expect(request.turns.map((t) => (t.kind === 'tool_call' ? [t.name, t.argumentsJson] : null))).toEqual([
      ['multi_agent_v1.spawn_agent', '{}'],
      ['f', '{}'],
      ['f', '{}'],
      ['f', '{"a":1}'],
      ['f', '{oops'],
    ]);
    expect(warnings.map((w) => w.code)).toEqual(['bad_tool_arguments']);
  });

  it('images: data URLs in user messages, detail kept, remote URLs replaced by a placeholder', () => {
    const { request, warnings } = decodeResponsesRequest(
      minimal({
        input: [
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'look' },
              { type: 'input_image', image_url: 'data:Image/JPEG;base64,AAEC\nAw==', detail: 'high' },
              { type: 'input_image', image_url: { url: 'data:image/webp;base64,UklG' } },
              { type: 'input_image', image_url: 'https://example.invalid/a.png' },
              { type: 'input_image', image_url: 'data:image/svg+xml;utf8,<svg/>' },
            ],
          },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA' }],
          },
        ],
      }),
    );
    expect(request.turns[0]).toEqual({
      kind: 'user',
      parts: [
        { type: 'text', text: 'look' },
        { type: 'image', mime: 'image/jpeg', dataBase64: 'AAECAw==', detail: 'high' },
        { type: 'image', mime: 'image/webp', dataBase64: 'UklG' },
        { type: 'text', text: '[image omitted: unsupported image source]' },
        { type: 'text', text: '[image omitted: unsupported image source]' },
      ],
    });
    expect(request.turns).toHaveLength(1);
    expect(warnings.map((w) => w.code)).toEqual([
      'unsupported_image',
      'unsupported_image',
      'ignored_content',
    ]);
  });

  it('maps reasoning.effort, including the OpenAI-only "minimal"', () => {
    const effort = (e: unknown) =>
      decodeResponsesRequest(minimal({ reasoning: { effort: e, summary: 'auto' } })).request.effort;
    expect(effort('high')).toBe('high');
    expect(effort('XHIGH')).toBe('xhigh');
    expect(effort('minimal')).toBe('low');
    expect(effort(null)).toBeUndefined();
    const { request, warnings } = decodeResponsesRequest(minimal({ reasoning: { effort: 'turbo' } }));
    expect(request.effort).toBeUndefined();
    expect(warnings[0]?.code).toBe('unknown_effort');
  });

  it('parallel_tool_calls defaults to true, false is respected', () => {
    expect(decodeResponsesRequest(minimal()).request.allowParallel).toBe(true);
    expect(decodeResponsesRequest(minimal({ parallel_tool_calls: false })).request.allowParallel).toBe(false);
  });

  it('a function tool without parameters gets an empty object schema', () => {
    const { request } = decodeResponsesRequest(
      minimal({ tools: [{ type: 'function', name: 'ping' }, { type: 'function' }, 'junk'] }),
    );
    expect(request.tools).toEqual([
      { name: 'ping', description: '', parameters: { type: 'object', properties: {} } },
    ]);
  });
});
