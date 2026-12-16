# fake-agy

A stand-in for the official `agy` CLI. Every test that needs agy uses this; no test may spawn the real one
(see `CLAUDE.md`). It replays a scenario and records what it received.

- `fake-agy.mjs`: the fake itself. Plain Node, no dependencies: `node fake-agy.mjs <agy args>`.
- `fake-agy.cmd`: Windows wrapper, so it can be configured as `agy.path` like a real `agy.exe`.
- `../fake-agy.ts`: the test API (`createFakeAgy`, `waitForProcessExit`, ...).
- `../../fixtures/agy/synthetic/*.json`: hand-written scenarios. Event shapes follow the official headless docs
  and `docs/05-research-notes.md` §2. Recordings from the real agy (spike S0) go in `test/fixtures/agy/<version>/`
  and use the same format.

## Environment

| Variable | Meaning |
|---|---|
| `FAKE_AGY_SCENARIO` | Path to a scenario file. Unset: echo the prompt back as a `SUCCESS` result. |
| `FAKE_AGY_RECORD_DIR` | Directory for `invocation-<n>.json` records. Unset: nothing is recorded. |

## Scenario format

```jsonc
{
  "description": "what this scenario is for",
  "stdin": "eof",            // default: read stdin until it is closed, then run the steps. "none": ignore stdin
  "steps": [
    { "event": { "event": "init", "conversation_id": "c1", "init": { "tools": [], "permission_mode": "request-review" } } },
    { "raw": "text written to stdout as is (no newline added)" },
    { "stderr": "a line for stderr" },
    { "sleepMs": 100 },
    { "spawnGrandchild": true }, // starts a long-lived child process (for process-tree kill tests)
    { "hang": true },            // never finish
    { "event": { "event": "result", "result": { "status": "SUCCESS", "response": "{{prompt}}" } } }
  ],
  "exitCode": 0,
  "runs": [ /* optional: one { steps, exitCode } per invocation; the last one repeats */ ],
  "subcommands": { "models": { "stdin": "none", "steps": [{ "raw": "m1\nm2\n" }] } }
}
```

Strings in steps may use `{{prompt}}`, `{{promptLength}}`, `{{cwd}}`, `{{pid}}`, `{{model}}` and `{{runIndex}}`.

## Behaviour that mirrors agy

- `-p`/`--print`/`--prompt`, `-i`, `--dangerously-skip-permissions` in any spelling: exit 99 with a message on
  stderr. (The real agy accepts them; the fake refuses so the relay's tests fail loudly.)
- `--input-format stream-json` without `--output-format stream-json`: exit 2.
- stdin line that is not JSON, has no `event`, or has a non-text content block: exit 1.
- `agy models` and `agy usage` answer with built-in output unless the scenario overrides them.

## Record format

`invocation-<n>.json`: `pid`, `argv`, `cwd`, `subcommand`, `stdin` (raw text), `stdinClosed`, `stdinLines`,
`runIndex`, `grandchildPids`, `startedAt`, `finishedAt`, `exitCode`.

## `agy acp` (fake ACP agent)

`fake-agy acp` speaks ACP (JSON-RPC 2.0, one message per line on stdin/stdout). Its answers follow the real agy
1.5.32 session in `test/fixtures/agy/1.5.32/acp-hello.log.json`; tool calls, permission requests and cancel follow
the ACP spec. It handles `initialize`, `session/new` (session ids `fake-session-<n>`, models `fake-model-low|medium|high`,
config options `model` = `fake-model` and `thought_level`), `session/set_mode`, `session/set_config_option`,
`session/set_model`, `session/close`, `session/prompt` and the `session/cancel` notification. Scenario key `acp`:

```jsonc
{
  "acp": {
    "startStderr": ["Authentication required ..."], // written at start-up
    "hangOnStart": true,                              // never answer initialize
    "exitOnStart": 1,
    "methods": { "session/set_config_option": { "error": { "code": -32601, "message": "no" } } }, // or result / sleepMs
    "turns": [                                        // n-th session/prompt (counted across processes); last repeats
      {
        "ignoreCancel": false,
        "steps": [
          { "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "{{prompt}}" } } },
          { "requestPermission": { "toolCall": { "toolCallId": "t1", "kind": "execute" }, "options": [ /* ... */ ] } },
          { "sleepMs": 100 }, { "stderr": "line" }, { "exit": 3 }, { "hang": true },
          { "error": { "code": -32000, "message": "auth" } },
          { "result": { "stopReason": "end_turn", "usage": { "inputTokens": 1, "outputTokens": 1, "totalTokens": 2 } } }
        ]
      }
    ]
  }
}
```

Strings may use `{{prompt}}`, `{{cwd}}` (the session's cwd) and `{{sessionId}}`. The record gets an `acp` field:
`received` (every message from the client) and `sessions` (`cwd`, `mcpServers`, the `calls` made on the session,
and the `permissionAnswers` the client gave).
