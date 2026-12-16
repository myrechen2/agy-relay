/**
 * Test-only, minimal Responses -> CanonicalRequest conversion so prompt/contract tests can use the
 * recorded Codex traffic before the real codec (T3) lands. Not a substitute for src/codec.
 */
import type {
  CanonicalItem,
  CanonicalRequest,
  ContentPart,
  ResponsesContentPart,
  ResponsesRequest,
  ToolSpec,
} from '../../../src/types/index.js';

function toParts(content: ResponsesContentPart[] | string): ContentPart[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  const parts: ContentPart[] = [];
  for (const p of content) {
    if ((p.type === 'input_text' || p.type === 'output_text') && typeof p.text === 'string') {
      parts.push({ type: 'text', text: p.text });
    } else if (p.type === 'input_image' && typeof p.image_url === 'string') {
      const m = /^data:([^;]+);base64,(.*)$/s.exec(p.image_url);
      if (m) parts.push({ type: 'image', mime: m[1]!, dataBase64: m[2]! });
    }
  }
  return parts;
}

export function canonicalFromFixture(body: ResponsesRequest): CanonicalRequest {
  const systemTexts: string[] = [];
  const turns: CanonicalItem[] = [];
  for (const item of body.input) {
    if (item.type === 'message') {
      const m = item as Extract<ResponsesRequest['input'][number], { type: 'message'; role: string }>;
      const parts = toParts(m.content);
      if (m.role === 'developer' || m.role === 'system') {
        systemTexts.push(parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n'));
      } else if (m.role === 'assistant') {
        turns.push({ kind: 'assistant', text: parts.map((p) => (p.type === 'text' ? p.text : '')).join('') });
      } else {
        turns.push({ kind: 'user', parts });
      }
    } else if (item.type === 'function_call') {
      const c = item as { call_id: string; name: string; arguments: string };
      turns.push({ kind: 'tool_call', callId: c.call_id, name: c.name, argumentsJson: c.arguments });
    } else if (item.type === 'function_call_output') {
      const o = item as { call_id: string; output: string | ResponsesContentPart[] };
      turns.push({ kind: 'tool_result', callId: o.call_id, parts: toParts(o.output) });
    }
  }
  const tools: ToolSpec[] = [];
  for (const t of body.tools ?? []) {
    if (t.type === 'function') {
      const f = t as { name: string; description?: string; parameters?: Record<string, unknown> };
      tools.push({ name: f.name, description: f.description ?? '', parameters: f.parameters ?? {} });
    } else if (t.type === 'namespace') {
      const ns = t as {
        name: string;
        tools: { name: string; description?: string; parameters?: Record<string, unknown> }[];
      };
      for (const f of ns.tools) {
        tools.push({
          name: `${ns.name}.${f.name}`,
          description: f.description ?? '',
          parameters: f.parameters ?? {},
        });
      }
    }
  }
  if (body.instructions) systemTexts.unshift(body.instructions);
  return {
    sessionKey: body.prompt_cache_key ?? 'test',
    model: body.model,
    systemTexts,
    turns,
    tools,
    allowParallel: body.parallel_tool_calls ?? true,
  };
}
