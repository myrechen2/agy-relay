/**
 * CanonicalRequest -> the single text prompt sent to agy (docs/02 §6.1).
 *
 * agy only takes one text message, so the structured Responses conversation is flattened into a
 * tagged transcript. Embedded text (Codex system prompt, user input, tool output) cannot close one
 * of our tags: any `</tag>` for a tag we use is written as `<\/tag>`.
 */
import { createHash } from 'node:crypto';
import type { CanonicalItem, CanonicalRequest, ContentPart, ToolSpec } from '../types/index.js';
import { truncateMiddle, utf8Bytes } from './truncate.js';

export type ImagePart = Extract<ContentPart, { type: 'image' }>;

export interface RenderOptions {
  /** Max UTF-8 bytes of text per tool result; head and tail are kept. Default 32768, <= 0 disables. */
  toolResultMaxBytes?: number;
  /** Correction from the contract module on a retry; rendered after the output rules. */
  repairNote?: string;
  /**
   * How an image appears in the transcript. The media module (T15) will save images to the
   * isolated directory and return a file reference; until then a placeholder is used.
   */
  renderImage?: (part: ImagePart) => string;
}

export interface RenderedPrompt {
  text: string;
  /** UTF-8 size of `text`. */
  bytes: number;
  /** sha256 of `text`, for logs when logPrompts is off. */
  sha256: string;
  /** Number of tool results that were cut to toolResultMaxBytes. */
  truncatedToolResults: number;
  /** Number of image parts in the conversation. */
  images: number;
}

export const DEFAULT_TOOL_RESULT_MAX_BYTES = 32_768;

const TAGS = [
  'relay_role',
  'codex_system',
  'available_tools',
  'tool',
  'conversation',
  'user_message',
  'assistant_message',
  'tool_call',
  'tool_result',
  'output_rules',
  'repair_note',
] as const;

const CLOSING_TAG = new RegExp(`</(${TAGS.join('|')})>`, 'g');

/** Stops embedded text from closing one of the transcript's own tags. */
export function escapeEmbedded(text: string): string {
  return text.replace(CLOSING_TAG, '<\\/$1>');
}

function attr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

export function defaultImagePlaceholder(part: ImagePart): string {
  const kb = Math.max(1, Math.round((part.dataBase64.length * 3) / 4 / 1024));
  return `[image ${part.mime}, about ${kb} KB: not shown, this relay cannot pass images to the model yet]`;
}

const RELAY_ROLE = `You are acting as the language model behind another coding agent program, Codex CLI.
Codex sends you the conversation below and runs tools on your behalf.

You must not use any tools of your own: do not read or write files, do not run commands, do not
browse, do not start subagents. You have no access to the user's machine; only Codex does, and the
directory you run in is an empty placeholder unrelated to the user's project.

Your only output is one JSON object that follows the required schema: a message for the user,
tool calls for Codex to run, or both. Codex runs the tool calls and their results appear in the
next turn as tool_result entries.

The Codex instructions below describe how to work as a coding agent. Follow them, with one change:
wherever they say you can run commands, edit files or call tools, you do it by putting tool calls
in "tool_calls".`;

function renderTools(tools: readonly ToolSpec[]): string {
  if (tools.length === 0) return '<available_tools>\n(none)\n</available_tools>';
  const blocks = tools.map((t) => {
    const lines = [`<tool name="${attr(t.name)}">`];
    if (t.description) lines.push(`description: ${escapeEmbedded(t.description)}`);
    lines.push(`parameters: ${escapeEmbedded(JSON.stringify(t.parameters ?? {}))}`);
    lines.push('</tool>');
    return lines.join('\n');
  });
  return `<available_tools>\n${blocks.join('\n')}\n</available_tools>`;
}

function outputRules(tools: readonly ToolSpec[], allowParallel: boolean): string {
  const rules: string[] = [
    'Output exactly one JSON object with the keys "message" and "tool_calls" and nothing else: no Markdown fences, no text before or after it.',
  ];
  if (tools.length === 0) {
    rules.push('No tools are available in this turn: "tool_calls" must be an empty array.');
  } else {
    const names = tools.map((t) => t.name).join(', ');
    const example = tools.some((t) => t.name === 'exec_command')
      ? '{"name":"exec_command","arguments_json":"{\\"cmd\\":\\"ls -la\\"}"}'
      : `{"name":${JSON.stringify(tools[0]!.name)},"arguments_json":"{\\"key\\":\\"value\\"}"}`;
    rules.push(
      `Each tool call has "name", one of: ${names}; and "arguments_json", a string holding a JSON object that matches that tool's parameters, for example ${example}.`,
      allowParallel
        ? 'You may return several tool calls in one turn when they do not depend on each other; Codex runs them in order.'
        : 'Return at most one tool call per turn.',
      'When you need information such as file contents or command output, call a tool. Never guess file contents or command results.',
      'To change files, use the tools and commands the Codex instructions describe (for example apply_patch run through exec_command), never tools of your own.',
    );
  }
  rules.push(
    'When the task is done, or you need the user to answer or decide something, return an empty "tool_calls" array and put your reply in "message".',
    'Describing a tool call in "message" does nothing; only "tool_calls" is executed.',
  );
  return `<output_rules>\n${rules.map((r) => `- ${r}`).join('\n')}\n</output_rules>`;
}

interface PartsRender {
  text: string;
  images: number;
}

function renderParts(parts: readonly ContentPart[], renderImage: (p: ImagePart) => string): PartsRender {
  let images = 0;
  const out = parts.map((p) => {
    if (p.type === 'text') return p.text;
    images++;
    return renderImage(p);
  });
  return { text: out.join('\n'), images };
}

interface ConversationRender {
  text: string;
  images: number;
  truncated: number;
}

function renderConversation(
  turns: readonly CanonicalItem[],
  maxBytes: number,
  renderImage: (p: ImagePart) => string,
): ConversationRender {
  const callNames = new Map<string, string>();
  for (const t of turns) if (t.kind === 'tool_call') callNames.set(t.callId, t.name);

  let images = 0;
  let truncated = 0;
  const blocks: string[] = [];
  for (const t of turns) {
    switch (t.kind) {
      case 'user': {
        const r = renderParts(t.parts, renderImage);
        images += r.images;
        blocks.push(`<user_message>\n${escapeEmbedded(r.text)}\n</user_message>`);
        break;
      }
      case 'assistant':
        blocks.push(`<assistant_message>\n${escapeEmbedded(t.text)}\n</assistant_message>`);
        break;
      case 'tool_call':
        blocks.push(
          `<tool_call id="${attr(t.callId)}" name="${attr(t.name)}">${escapeEmbedded(t.argumentsJson)}</tool_call>`,
        );
        break;
      case 'tool_result': {
        const r = renderParts(t.parts, renderImage);
        images += r.images;
        const cut = truncateMiddle(r.text, maxBytes);
        if (cut !== r.text) truncated++;
        const name = callNames.get(t.callId);
        const nameAttr = name === undefined ? '' : ` name="${attr(name)}"`;
        blocks.push(
          `<tool_result id="${attr(t.callId)}"${nameAttr}>\n${escapeEmbedded(cut)}\n</tool_result>`,
        );
        break;
      }
    }
  }
  const body = blocks.length > 0 ? blocks.join('\n') : '(empty)';
  return { text: `<conversation>\n${body}\n</conversation>`, images, truncated };
}

/** Renders the whole prompt. Pure: the same request and options always give the same text. */
export function renderPrompt(req: CanonicalRequest, opts: RenderOptions = {}): RenderedPrompt {
  const maxBytes = opts.toolResultMaxBytes ?? DEFAULT_TOOL_RESULT_MAX_BYTES;
  const renderImage = opts.renderImage ?? defaultImagePlaceholder;

  const sections: string[] = [`<relay_role>\n${RELAY_ROLE}\n</relay_role>`];

  const system = req.systemTexts.filter((s) => s.trim().length > 0);
  if (system.length > 0) {
    sections.push(`<codex_system>\n${escapeEmbedded(system.join('\n\n'))}\n</codex_system>`);
  }

  sections.push(renderTools(req.tools));
  const conv = renderConversation(req.turns, maxBytes, renderImage);
  sections.push(conv.text);
  sections.push(outputRules(req.tools, req.allowParallel));

  if (opts.repairNote && opts.repairNote.trim().length > 0) {
    sections.push(`<repair_note>\n${escapeEmbedded(opts.repairNote.trim())}\n</repair_note>`);
  }
  sections.push('Reply now with the JSON object for your next step.');

  const text = sections.join('\n\n');
  return {
    text,
    bytes: utf8Bytes(text),
    sha256: createHash('sha256').update(text).digest('hex'),
    truncatedToolResults: conv.truncated,
    images: conv.images,
  };
}
