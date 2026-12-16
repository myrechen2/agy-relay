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
  /** Upper bound for the whole prompt in UTF-8 bytes. Default DEFAULT_MAX_PROMPT_BYTES, <= 0 disables. */
  maxPromptBytes?: number;
  /**
   * Images were saved as files in agy's working directory (media module) and renderImage points at them: the
   * output rules then allow agy to open those image files, and only those.
   */
  imagesAsFiles?: boolean;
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
  /** Tool results cut further to fit maxPromptBytes. */
  shrunkToolResults: number;
  /** Oldest conversation items left out to fit maxPromptBytes. */
  omittedTurns: number;
}

export const DEFAULT_TOOL_RESULT_MAX_BYTES = 32_768;

/**
 * Largest prompt sent to agy. agy 1.5.32 truncates stdin messages above about 190,000 bytes ("Your message was
 * truncated", spike S0 run 2); keep a margin.
 */
export const DEFAULT_MAX_PROMPT_BYTES = 180_000;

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

function outputRules(tools: readonly ToolSpec[], allowParallel: boolean, imageFiles: boolean): string {
  const rules: string[] = [
    'Output exactly one JSON object with the keys "message" and "tool_calls" and nothing else: no Markdown fences, no text before or after it.',
  ];
  if (imageFiles) {
    rules.push(
      'Images in the conversation were saved as files in your working directory. You may open those image files, and only those, to look at them; this is the one exception to not using tools of your own.',
    );
  }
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

interface Block {
  text: string;
  bytes: number;
  images: number;
  /** Tool results only: the full text and the name, so the block can be re-rendered smaller. */
  toolResult?: { callId: string; name: string | undefined; full: string; truncated: boolean };
}

function renderToolResult(callId: string, name: string | undefined, body: string): string {
  const nameAttr = name === undefined ? '' : ` name="${attr(name)}"`;
  return `<tool_result id="${attr(callId)}"${nameAttr}>\n${escapeEmbedded(body)}\n</tool_result>`;
}

function block(text: string, images = 0, toolResult?: Block['toolResult']): Block {
  const b: Block = { text, bytes: utf8Bytes(text), images };
  if (toolResult) b.toolResult = toolResult;
  return b;
}

function renderBlocks(
  turns: readonly CanonicalItem[],
  maxBytes: number,
  renderImage: (p: ImagePart) => string,
): Block[] {
  const callNames = new Map<string, string>();
  for (const t of turns) if (t.kind === 'tool_call') callNames.set(t.callId, t.name);

  return turns.map((t) => {
    switch (t.kind) {
      case 'user': {
        const r = renderParts(t.parts, renderImage);
        return block(`<user_message>\n${escapeEmbedded(r.text)}\n</user_message>`, r.images);
      }
      case 'assistant':
        return block(`<assistant_message>\n${escapeEmbedded(t.text)}\n</assistant_message>`);
      case 'tool_call':
        return block(
          `<tool_call id="${attr(t.callId)}" name="${attr(t.name)}">${escapeEmbedded(t.argumentsJson)}</tool_call>`,
        );
      case 'tool_result': {
        const r = renderParts(t.parts, renderImage);
        const cut = truncateMiddle(r.text, maxBytes);
        const name = callNames.get(t.callId);
        return block(renderToolResult(t.callId, name, cut), r.images, {
          callId: t.callId,
          name,
          full: r.text,
          truncated: cut !== r.text,
        });
      }
    }
  });
}

/** Size a tool result is cut to when the whole prompt is over budget. */
export const SHRUNK_TOOL_RESULT_BYTES = 1_024;

const OMITTED_NOTE =
  "<user_message>\n[agy-relay: earlier parts of this conversation were left out to fit the model's input limit. Ask Codex to re-read anything you need.]\n</user_message>";

interface FitResult {
  blocks: Block[];
  shrunk: number;
  omitted: number;
}

/**
 * Makes the conversation fit in `budget` bytes (docs/spike S0 run 2: agy truncates input above about
 * 190,000 bytes). First cuts tool results to SHRUNK_TOOL_RESULT_BYTES, oldest first and never the newest one;
 * then leaves out the oldest items, keeping at least the last one.
 */
function fitBlocks(blocks: Block[], budget: number): FitResult {
  const out = [...blocks];
  // +1 per block for the joining newline.
  let total = out.reduce((n, b) => n + b.bytes + 1, 0);
  let shrunk = 0;
  if (total <= budget) return { blocks: out, shrunk, omitted: 0 };

  const lastResult = out.map((b) => b.toolResult !== undefined).lastIndexOf(true);
  for (let i = 0; i < out.length && total > budget; i++) {
    const b = out[i]!;
    if (!b.toolResult || i === lastResult || b.bytes <= SHRUNK_TOOL_RESULT_BYTES + 200) continue;
    const small = block(
      renderToolResult(
        b.toolResult.callId,
        b.toolResult.name,
        truncateMiddle(b.toolResult.full, SHRUNK_TOOL_RESULT_BYTES),
      ),
      b.images,
      { ...b.toolResult, truncated: true },
    );
    total += small.bytes - b.bytes;
    out[i] = small;
    shrunk++;
  }
  if (total <= budget) return { blocks: out, shrunk, omitted: 0 };

  const note = utf8Bytes(OMITTED_NOTE) + 1;
  let omitted = 0;
  while (out.length - omitted > 1 && total + note > budget) {
    total -= out[omitted]!.bytes + 1;
    omitted++;
  }
  // A tool result must not lose its call: start at a non-result item when possible.
  while (omitted < out.length - 1 && out[omitted]!.toolResult) {
    total -= out[omitted]!.bytes + 1;
    omitted++;
  }
  const kept = out.slice(omitted);
  return { blocks: [block(OMITTED_NOTE), ...kept], shrunk, omitted };
}

/** Renders the whole prompt. Pure: the same request and options always give the same text. */
export function renderPrompt(req: CanonicalRequest, opts: RenderOptions = {}): RenderedPrompt {
  const maxBytes = opts.toolResultMaxBytes ?? DEFAULT_TOOL_RESULT_MAX_BYTES;
  const maxPromptBytes = opts.maxPromptBytes ?? DEFAULT_MAX_PROMPT_BYTES;
  const renderImage = opts.renderImage ?? defaultImagePlaceholder;

  const head: string[] = [`<relay_role>\n${RELAY_ROLE}\n</relay_role>`];
  const system = req.systemTexts.filter((s) => s.trim().length > 0);
  if (system.length > 0) {
    head.push(`<codex_system>\n${escapeEmbedded(system.join('\n\n'))}\n</codex_system>`);
  }
  head.push(renderTools(req.tools));

  let blocks = renderBlocks(req.turns, maxBytes, renderImage);
  const imageFiles = (opts.imagesAsFiles ?? false) && blocks.some((b) => b.images > 0);
  const tail: string[] = [outputRules(req.tools, req.allowParallel, imageFiles)];
  if (opts.repairNote && opts.repairNote.trim().length > 0) {
    tail.push(`<repair_note>\n${escapeEmbedded(opts.repairNote.trim())}\n</repair_note>`);
  }
  tail.push('Reply now with the JSON object for your next step.');

  let shrunk = 0;
  let omitted = 0;
  if (maxPromptBytes > 0) {
    // Fixed parts + "<conversation>\n" + "\n</conversation>" + the "\n\n" separators between sections.
    const fixed =
      utf8Bytes(head.join('\n\n')) +
      utf8Bytes(tail.join('\n\n')) +
      utf8Bytes('<conversation>\n\n</conversation>') +
      4;
    const fit = fitBlocks(blocks, maxPromptBytes - fixed);
    ({ blocks, shrunk, omitted } = fit);
  }

  const body = blocks.length > 0 ? blocks.map((b) => b.text).join('\n') : '(empty)';
  const text = [...head, `<conversation>\n${body}\n</conversation>`, ...tail].join('\n\n');
  return {
    text,
    bytes: utf8Bytes(text),
    sha256: createHash('sha256').update(text).digest('hex'),
    truncatedToolResults: blocks.filter((b) => b.toolResult?.truncated).length,
    images: blocks.reduce((n, b) => n + b.images, 0),
    shrunkToolResults: shrunk,
    omittedTurns: omitted,
  };
}
