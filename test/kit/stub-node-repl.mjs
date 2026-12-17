#!/usr/bin/env node
// Stand-in for the `node_repl` MCP server behind Codex's Computer Use / Browser Use plugins, for
// test/e2e/codex-fake-agy.mjs. stdio MCP: one tool `js`; every call answers with a text line and a 1x1 PNG
// "screenshot". Appends each received JSON-RPC message to the log file given as the first argument.
/* global process */
import fs from 'node:fs';
import readline from 'node:readline';

const logFile = process.argv[2];
const STUB_SCREEN_TEXT = 'stub-screen-marker-77';
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(msg) + '\n');
  if (msg.id === undefined) return;
  let result = {};
  if (msg.method === 'initialize') {
    result = {
      protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'node_repl', version: '0.0.0' },
    };
  } else if (msg.method === 'tools/list') {
    result = {
      tools: [
        {
          name: 'js',
          description:
            'Run JavaScript in a persistent Node REPL with a computer API (screenshot, click, type).',
          inputSchema: {
            type: 'object',
            properties: { code: { type: 'string', description: 'JavaScript to run' } },
            required: ['code'],
          },
        },
      ],
    };
  } else if (msg.method === 'tools/call') {
    result = {
      content: [
        { type: 'text', text: `screenshot taken: ${STUB_SCREEN_TEXT}` },
        { type: 'image', data: PNG, mimeType: 'image/png' },
      ],
    };
  }
  send({ jsonrpc: '2.0', id: msg.id, result });
});
