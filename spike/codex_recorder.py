"""Minimal fake Responses API server used to record what Codex CLI sends.

Spike tool only (not product code). Usage:
    python codex_recorder.py <out_dir> [mode]
Modes:
    text                 reply with a plain assistant message (default)
    tool                 first reply calls $TOOLNAME with $TOOLARGS; after the
                         function_call_output comes back, reply with text
    parallel             like tool, but emits two exec_command calls at once
    fail:<code>          emit response.failed with error.code=<code>
    keepalive:<n>        send n response.in_progress events, 1 s apart, first
Env: PORT (default 8787), TOOLNAME (default exec_command), TOOLARGS (JSON string)

Point Codex at it with ~/.codex/config.toml:
    model = "agy-gemini"
    model_provider = "agyrelay"
    [model_providers.agyrelay]
    name = "agy relay"
    base_url = "http://127.0.0.1:8787/v1"
    env_key = "AGY_RELAY_KEY"
    wire_api = "responses"
"""
import http.server
import itertools
import json
import os
import sys
import time

OUT = sys.argv[1]
MODE = sys.argv[2] if len(sys.argv) > 2 else "text"
COUNTER = itertools.count(1)


def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n".encode()


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _dump(self, n, kind, payload):
        with open(os.path.join(OUT, f"{n:02d}_{kind}.json"), "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=1, ensure_ascii=False)

    def do_GET(self):
        n = next(COUNTER)
        self._dump(n, "GET", {"path": self.path, "headers": dict(self.headers)})
        body = json.dumps({"object": "list", "data": [{"id": "agy-gemini", "object": "model"}]}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        n = next(COUNTER)
        raw = self.rfile.read(int(self.headers.get("content-length", 0)))
        try:
            body = json.loads(raw)
        except Exception:
            body = raw.decode(errors="replace")
        headers = dict(self.headers)
        headers.pop("authorization", None)
        headers.pop("Authorization", None)
        self._dump(n, "POST", {"path": self.path, "headers": headers, "body": body})

        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        w = self.wfile.write
        rid = f"resp_{n}"
        w(sse("response.created", {"type": "response.created", "response": {"id": rid}}))

        if MODE.startswith("keepalive:"):
            for _ in range(int(MODE.split(":", 1)[1])):
                w(sse("response.in_progress", {"type": "response.in_progress", "response": {"id": rid}}))
                self.wfile.flush()
                time.sleep(1)
        if MODE.startswith("fail:"):
            err = {"code": MODE.split(":", 1)[1], "message": "agy-relay test failure"}
            w(sse("response.failed", {"type": "response.failed",
                                      "response": {"id": rid, "status": "failed", "error": err}}))
            self.wfile.flush()
            return

        inputs = body.get("input", []) if isinstance(body, dict) else []
        has_output = any(i.get("type") in ("function_call_output", "custom_tool_call_output") for i in inputs)
        idx = 0
        if MODE in ("tool", "parallel") and not has_output:
            calls = []
            if MODE == "tool":
                calls.append((os.environ.get("TOOLNAME", "exec_command"),
                              os.environ.get("TOOLARGS", '{"cmd":"echo hi"}')))
            else:
                calls += [("exec_command", json.dumps({"cmd": f"echo par{k}"})) for k in (1, 2)]
            for k, (name, args) in enumerate(calls, 1):
                item = {"type": "function_call", "id": f"fc_{k}", "call_id": f"call_{k}",
                        "name": name, "arguments": args}
                w(sse("response.output_item.added", {"type": "response.output_item.added",
                                                     "output_index": idx, "item": {**item, "arguments": ""}}))
                w(sse("response.output_item.done", {"type": "response.output_item.done",
                                                    "output_index": idx, "item": item}))
                idx += 1
        else:
            text = "OK from recorder"
            item = {"type": "message", "id": "msg_1", "role": "assistant",
                    "content": [{"type": "output_text", "text": text}]}
            w(sse("response.output_item.added", {"type": "response.output_item.added",
                                                 "output_index": 0, "item": {**item, "content": []}}))
            w(sse("response.output_text.delta", {"type": "response.output_text.delta", "item_id": "msg_1",
                                                 "output_index": 0, "content_index": 0, "delta": text}))
            w(sse("response.output_item.done", {"type": "response.output_item.done",
                                                "output_index": 0, "item": item}))
        w(sse("response.completed", {"type": "response.completed", "response": {
            "id": rid, "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}}}))
        self.wfile.flush()


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    port = int(os.environ.get("PORT", "8787"))
    print(f"recording to {OUT} on 127.0.0.1:{port}, mode={MODE}")
    http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
