# 02 · 技术设计文档

| 项 | 值 |
|---|---|
| 版本 | v0.1(Phase 1 设计稿) |
| 日期 | 2026-12-16 |
| 依据 | [PRD](01-PRD.md)、[调研记录](05-research-notes.md)、ADR-000 ~ ADR-004 |
| 基线版本 | Codex CLI 0.178.0;agy 以用户本机版本为准(Spike 记录) |

标注说明:**[已验证]** 表示已用真实 Codex 0.178.0 + 录制服务端实测;**[待 Spike]** 表示必须在用户 Windows 机器上用真实 agy 验证。

---

## 1. 总体架构

```mermaid
flowchart LR
    subgraph Codex["Codex CLI(执行工具)"]
      C1[对话循环] --> C2[工具执行: exec_command / view_image ...]
    end
    subgraph Relay["agy-relay(Node.js 本地进程)"]
      A[http-api<br/>/v1/responses /v1/models] --> CORE[relay-core<br/>编排]
      CORE --> X[responses-codec<br/>Responses⇄内部模型]
      CORE --> P[prompt<br/>提示渲染/契约 schema]
      CORE --> K[contract<br/>解析/校验/重试]
      CORE --> S[session<br/>上下文策略]
      CORE --> M[media<br/>图片落盘]
      CORE --> G[guard<br/>隔离/违规检测]
      CORE --> B[agy-backend<br/>子进程/NDJSON]
      OPS[ops<br/>配置/日志/录制/配额] -.-> CORE
    end
    Codex -- "POST /v1/responses (SSE)" --> A
    B -- "stdin: stream-json 消息<br/>stdout: init/step_update/result" --> AGY[agy.exe 官方客户端]
    AGY --> GOOGLE[(Google 服务<br/>AI Pro 订阅)]
```

核心原则:

1. **Codex 是唯一的执行者**。agy 只产出"下一步做什么"的结构化决定。
2. **agy 被当作黑盒子进程**,只通过其公开的 CLI 参数与 stdin/stdout 交互,不碰凭据、不碰私有 API。
3. **无状态优先**:MVP 每个 HTTP 请求独立启动一次 agy,全量回放上下文(ADR-001、ADR-004)。
4. **结构隔离优于提示约束**:agy 运行在空的隔离目录,看不到用户仓库(ADR-003)。

---

## 2. 外部接口

### 2.1 Codex 侧接入配置 [已验证]

`%USERPROFILE%\.codex\config.toml`(注意:项目级 `.codex/config.toml` 会忽略 provider 配置):

```toml
model = "gemini-4-hydrogen-medium"  # 会被映射为 agy --model,见 §6.4
model_provider = "agyrelay"
model_context_window = 64000        # 网关提示上限约 180 KB,见 §6.1;Codex 片段另设 model_auto_compact_token_limit = 50000

[model_providers.agyrelay]
name = "agy relay"
base_url = "http://127.0.0.1:8787/v1"
env_key = "AGY_RELAY_KEY"           # 网关启动时生成/读取的本地共享密钥
wire_api = "responses"              # 唯一支持的值,chat 已被移除
stream_idle_timeout_ms = 600000     # 配合保活事件,双保险
request_max_retries = 2
stream_max_retries = 2
```

`agy-relay codex-use` 把这些设置写进用户的 `config.toml`(先备份,保留其余内容),`agy-relay codex-restore` 撤销;`scripts/codex-agy.ps1` 是它们的菜单入口(`src/ops/codex-switch.ts`,使用说明见 06 §5.1)。

### 2.2 `POST /v1/responses` 请求子集 [已验证]

Codex 0.178.0 实际发送的字段(完整样本见 `docs/fixtures/codex-0.178/`):

| 字段 | 示例 | 网关处理 |
|---|---|---|
| `model` | `"agy-gemini"` | 映射为 agy 模型 |
| `stream` | `true` | 只支持 `true`;`false` 返回 400 |
| `instructions` | 空 | 若有则作为系统指令 |
| `input[]` | 见下表 | 翻译为对话 |
| `tools[]` | 13 个左右 | 白名单过滤后写入提示 |
| `tool_choice` | `"auto"` | 忽略(总是 auto) |
| `parallel_tool_calls` | `true` | 允许契约返回多个调用 [已验证 Codex 能并行执行] |
| `reasoning` | `{"summary":"auto"}`,可能带 `effort` | `effort` → `--effort` |
| `store` | `false` | 说明 Codex 每次都全量发送历史 |
| `include` | `["reasoning.encrypted_content"]` | 忽略 |
| `prompt_cache_key` | 会话 UUID | 作为会话键 |
| `client_metadata` | turn_id 等 | 记日志 |

关键请求头:`session-id`、`thread-id`、`x-codex-turn-metadata`(JSON,含 `turn_id`、`request_kind`、`workspaces`)、`authorization: Bearer <env_key>`。

`input[]` 中出现的项目类型:

| type | 关键字段 | 说明 |
|---|---|---|
| `message` role=`developer` | `content[].input_text` | Codex 系统提示(~17 KB)、技能说明(~5 KB) |
| `message` role=`user` | `input_text` / `input_image` | `<environment_context>` 与用户输入 |
| `message` role=`assistant` | `output_text` | 之前的模型回复 |
| `function_call` | `call_id`、`name`、`arguments`(JSON 字符串) | 之前模型发起的调用(网关上次生成的) |
| `function_call_output` | `call_id`、`output`(字符串 **或** 内容数组) | 工具结果;`view_image` 返回 `[{type:"input_image", image_url:"data:image/png;base64,..."}]` |
| `reasoning` | — | 我们不产生,出现则忽略 |

`tools[]` 中出现的类型:`function`(如 `exec_command`、`write_stdin`、`view_image`、`list_agent_models`)、`namespace`(嵌套一组函数,如 `multi_agent_v1`、`goals`、`message_user`)、`web_search`。MCP 服务器的工具也以 `namespace` 出现,名字是 `mcp__<server>`(例:Computer Use / Browser Use 插件背后的 `node_repl` 服务器 → `mcp__node_repl`,内含函数 `js`;Codex 0.178 实测)。模型目录里 `tool_mode` 为 `code_mode`/`code_mode_only` 时,Codex 改发一个 `custom` 类型的 `exec` 工具(Lark 语法的自由文本 JS),网关无法执行,所以 agy 模型目录不开 Code Mode。注意在"未知模型元数据"下 **没有 `apply_patch` 工具**,文件编辑走 `exec_command`(Codex 系统提示里有 `apply_patch` 命令行用法)。

### 2.3 SSE 响应子集 [已验证]

最小可被 Codex 接受的事件序列:

```
event: response.created          data: {"type":"response.created","response":{"id":"resp_x"}}
event: response.in_progress      data: {...}            ← 保活,可重复;每 ≤ 15s 一次
event: response.output_item.added data: {"output_index":0,"item":{...空内容}}
event: response.output_text.delta data: {"item_id":"msg_1","output_index":0,"content_index":0,"delta":"..."}
event: response.output_item.done  data: {"output_index":0,"item":{完整 message 或 function_call}}
...(每个输出项重复 added/done)
event: response.completed        data: {"response":{"id":"resp_x","usage":{...}}}
```

实测要点:

- SSE 注释行(`: ping`)**不会**重置 Codex 空闲计时器;`response.in_progress` 事件**会**。保活必须用事件。
- 错误用 `response.failed`,`error.code` 决定 Codex 的表现:`rate_limit_exceeded` 会显示我们的 message(推荐用于额度耗尽),`insufficient_quota` 只显示固定文案,其他 code 显示为"stream disconnected"并触发重试。
- `function_call` 项需要 `id`、`call_id`、`name`、`arguments`(字符串)。
- 调用 `namespace` 里的函数时,`name` 只写函数名,另加 `namespace` 字段(例:`"name":"js","namespace":"mcp__node_repl"`)。写成扁平名 `mcp__node_repl.js` 时 Codex 0.178 报 `unsupported call` 并不执行。Codex 下一轮把这个调用按同样的两个字段带回 `input`。

### 2.4 `GET /v1/models`

返回 `{"object":"list","data":[{"id":..., "object":"model"}]}`,来源为 `agy models` 的缓存结果加配置中的别名。

---

## 3. 模块划分

每个模块是一个独立目录,有明确的输入/输出类型,可分配给不同的 worker 并行开发。依赖方向只能向下(上层依赖下层的接口,不依赖实现)。

| ID | 模块 | 目录 | 职责 | 依赖 |
|---|---|---|---|---|
| M1 | types | `src/types/` | 共享类型定义(本文 §4) | 无 |
| M2 | responses-codec | `src/codec/` | Responses 请求 → `CanonicalRequest`;`ModelDecision` → SSE 事件序列。纯函数 | M1 |
| M3 | prompt | `src/prompt/` | `CanonicalRequest` → agy 提示文本;生成契约 JSON Schema 文件;工具白名单过滤 | M1 |
| M4 | contract | `src/contract/` | 解析 agy 结果为 `ModelDecision`;按工具参数 schema 校验;给出重试/降级决定 | M1 |
| M5 | agy-backend | `src/backend/` | 启动 agy 子进程、写 stdin、解析 NDJSON 事件、超时/取消/杀进程树;`AgyBackend` 接口 + `OneShotBackend` 实现 | M1 |
| M6 | guard | `src/guard/` | 准备隔离工作目录、生成 `--settings`/模式参数、审计事件流中的工具使用 | M1 |
| M7 | session | `src/session/` | 会话键、上下文策略(MVP 全量回放;P2 增量复用 agy 对话) | M1, M5 |
| M8 | media | `src/media/` | 解码 `input_image` data URL,落盘到隔离目录,生命周期清理 | M1, M6 |
| M9 | relay-core | `src/core/` | 编排一次请求的完整流水线,含保活、重试循环 | M2–M8 |
| M10 | http-api | `src/http/` | HTTP 服务、鉴权、SSE 写出、断连处理 | M9 |
| M11 | ops | `src/ops/` | 配置加载、日志与脱敏、录制/回放、配额查询、CLI 入口 | M1 |
| M12 | testkit | `test/kit/` | fake-agy(按 fixture 回放 NDJSON 的假可执行文件)、Codex 请求 fixture、E2E 脚本 | M1 |

> 后续扩展:M5 的 `SessionPoolBackend`(常驻 stream-json 进程)与 `AcpBackend`(ACP stdio,T17 已实现,实验,见 §6.12)作为同一接口的新实现,不影响其他模块。

---

## 4. 核心类型与接口(M1)

以下为 TypeScript 草案,实施时以此为契约,修改需更新本文。

```ts
// ---------- 内部规范化请求 ----------
export interface CanonicalRequest {
  sessionKey: string;              // prompt_cache_key ?? session-id 头 ?? 随机
  turnId?: string;
  model: string;                   // Codex 传入的模型名
  effort?: 'none'|'low'|'medium'|'high'|'xhigh'|'max';
  systemTexts: string[];           // developer 消息 + instructions
  turns: CanonicalItem[];          // 按顺序
  tools: ToolSpec[];               // 已过白名单
  allowParallel: boolean;
}

export type CanonicalItem =
  | { kind: 'user'; parts: ContentPart[] }
  | { kind: 'assistant'; text: string }
  | { kind: 'tool_call'; callId: string; name: string; argumentsJson: string }
  | { kind: 'tool_result'; callId: string; parts: ContentPart[] };

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mime: string; dataBase64: string; detail?: string };

export interface ToolSpec {
  name: string;                    // 顶层函数名;namespace 工具展开为 "ns.fn"(哪些启用见 §6.3)。
                                   // 工具名和 namespace 名都不含 ".",输出时按第一个 "." 拆回 namespace + name(见 §2.3)
  description: string;
  parameters: JSONSchema;          // 原样保留,用于校验
}

// ---------- 模型决定(契约解析结果) ----------
export interface ModelDecision {
  message: string;                 // 给用户的文字,可为空
  toolCalls: { name: string; argumentsJson: string }[];
  raw: string;                     // agy 原始 response,便于审计
  degraded: boolean;               // true = 契约失败后降级为纯文本
}

// ---------- agy 后端 ----------
export interface AgyRunSpec {
  prompt: string;                  // 通过 stdin 的 stream-json user 消息发送
  cwd: string;                     // 隔离目录(guard 提供)
  model?: string;
  effort?: CanonicalRequest['effort'];
  mode: 'plan' | 'default';        // 见 ADR-003
  sandbox: boolean;
  settingsPath?: string;           // --settings <file>
  jsonSchemaPath?: string;         // --json-schema <file>(Windows 下必须用文件路径)
  conversationId?: string;         // P2:--conversation
  timeoutMs: number;
  signal: AbortSignal;             // Codex 断开 → 取消
}

export type AgyEvent =
  | { type: 'init'; conversationId?: string; tools: string[]; permissionMode: string; model?: string; raw: unknown }
  | { type: 'step'; stepIndex: number; state: 'ACTIVE'|'DONE'|'ERROR'; stepType: string;
      toolName?: string; textDelta?: string; toolInfo?: unknown; raw: unknown }
  | { type: 'result'; result: AgyResult }
  | { type: 'stderr'; line: string }
  | { type: 'unknown'; raw: unknown };

export interface AgyResult {
  conversationId: string;
  status: 'SUCCESS'|'ERROR'|'CANCELED'|'INTERRUPTED'|'INVALID'|'WAITING'|'RUNNING'|string;
  response: string;
  structuredOutput?: unknown;
  error?: string;
  deniedActions?: { action: string; display_name?: string }[];
  usage?: { input_tokens: number; output_tokens: number; thinking_tokens?: number; cache_read_tokens?: number; total_tokens: number };
  durationSeconds?: number;
  exitCode: number | null;
}

export interface AgyBackend {
  run(spec: AgyRunSpec, onEvent: (e: AgyEvent) => void): Promise<AgyResult>;
  listModels(): Promise<string[]>;           // agy models
  usage(): Promise<unknown>;                 // agy -p "/usage" --output-format json
}

// 由配置 agy.backend 选择实现(组合根 src/http/server.ts):
//   'oneshot'(默认,ADR-001):每个请求一个 agy 进程,stream-json
//   'acp'(T17,实验):一个常驻 `agy acp` 进程,每个请求一个 ACP 会话
export type AgyBackendKind = 'oneshot' | 'acp';

// ---------- guard ----------
export interface Isolation {
  cwd: string;                     // 例:%LOCALAPPDATA%\agy-relay\ws\<sessionKey>
  settingsPath: string;
  dispose(): Promise<void>;
}
export interface Guard {
  prepare(sessionKey: string): Promise<Isolation>;
  audit(e: AgyEvent): GuardVerdict;          // 每个事件调用
}
export type GuardVerdict = { ok: true } | { ok: false; reason: string; severity: 'warn'|'abort' };

// ---------- contract ----------
export interface ContractParser {
  parse(result: AgyResult, tools: ToolSpec[]): { ok: true; decision: ModelDecision } | { ok: false; error: string };
  repairNote(error: string): string;         // 重试时追加到提示末尾的纠正说明
}
```

---

## 5. 一次请求的数据流与时序

```mermaid
sequenceDiagram
    autonumber
    participant CX as Codex CLI
    participant H as http-api
    participant C as relay-core
    participant G as guard
    participant P as prompt/codec
    participant B as agy-backend
    participant A as agy.exe

    CX->>H: POST /v1/responses (stream, 全量 input + tools)
    H->>H: 校验 Bearer 密钥
    H-->>CX: 200 + response.created
    H->>C: handle(req, sseWriter, abortSignal)
    C->>P: codec.toCanonical(req) → prompt.render(canonical)
    C->>G: prepare(sessionKey) → 隔离目录 + settings
    C->>B: run(spec{mode=plan, cwd=隔离目录, jsonSchema})
    B->>A: spawn agy.exe --input-format stream-json --output-format stream-json ...
    B->>A: stdin: {"event":"user","message":{"content":"<提示>"}} 然后关闭 stdin
    loop agy 运行期间
        A-->>B: init / step_update ...
        B-->>C: AgyEvent
        C->>G: audit(event)(发现工具使用 → 记录或中止)
        C-->>CX: 每 10s 一次 response.in_progress(保活)
    end
    A-->>B: result {status, response, structured_output}
    B-->>C: AgyResult
    C->>C: contract.parse(result, tools)
    alt 解析失败且未超过重试次数
        C->>B: run(spec + repairNote)
    else 仍失败
        C->>C: 降级为纯文本 message
    end
    C->>P: codec.toSse(decision)
    C-->>CX: output_item.added/done(message 或 function_call ×N)
    C-->>CX: response.completed(usage)
    CX->>CX: 执行工具(exec_command 等)
    CX->>H: 下一次 POST(input 追加 function_call + function_call_output)
```

异常路径:

| 情况 | 处理 |
|---|---|
| Codex 断开连接 | abort → 杀 agy 进程树(Windows 用 `taskkill /T /F /PID`) |
| agy 超时(默认 10 分钟,可配) | 杀进程 → `response.failed`(code=`server_error`,Codex 会重试) |
| result.status=ERROR 且 error 含额度/配额关键字 [待 Spike 确认文案] | `response.failed`(code=`rate_limit_exceeded`,message 带 agy 原文) |
| 未登录 | stderr 出现 `Authentication required` 时**立刻杀进程**(否则 agy 会弹浏览器并等 60 秒),`response.failed` + 提示在终端运行 `agy login`。网关启动时先跑 `agy login --status`(退出 0 表示已登录,不会打开浏览器)做健康检查 |
| stderr 出现 `AGY_ERROR: {json}`(退出码 3) | 解析其中的 `short_error` 与 `retryable`,`retryable=false` 不重试 |
| 守卫判定 abort | 杀进程,按契约失败处理(重试一次,附加更强的禁止说明) |

---

## 6. 关键设计细节

### 6.1 提示渲染(M3)

agy 的输入只有一段文本,因此要把 Responses 的结构化对话"压平"为一份带标记的转录稿。结构:

```text
<relay_role> 你是 Codex 背后的模型端点;不能使用自己的任何工具;只输出符合 schema 的 JSON;
             所有动作都通过 tool_calls 请 Codex 执行(英文原文见 src/prompt/render.ts)</relay_role>

<codex_system> …developer 消息原文… </codex_system>

<available_tools>
<tool name="exec_command">
description: …
parameters: {...原始 JSON Schema...}
</tool>
</available_tools>

<conversation>
<user_message> … </user_message>
<tool_call id="call_1" name="exec_command">{"cmd":"ls"}</tool_call>
<tool_result id="call_1" name="exec_command"> …输出(超长时截断,保留头尾)… </tool_result>
<assistant_message> … </assistant_message>
</conversation>

<output_rules> 只输出 JSON;name 取值;arguments_json 示例;并行/单个调用;不要猜测;完成时 tool_calls 为空 </output_rules>

<repair_note> 仅重试时出现:contract.repairNote(error) 的内容 </repair_note>

Reply now with the JSON object for your next step.
```

实现说明(T4):

- 用 XML 风格的标签而不是 `[USER]` 行首标记:工具输出里出现 `[USER]` 之类的行时不会被误读。嵌入文本中我们自己标签的闭合形式(如 `</tool_result>`)一律写成 `<\/tool_result>`,防止文件内容"跳出"所在段落伪造对话。
- `renderPrompt()` 是纯函数,返回 `text`、`bytes`、`sha256`(供 `logPrompts` 关闭时记录)、截断条数与图片数。
- 图片在 T15 之前渲染为文字占位;`renderImage` 钩子留给 media 模块返回 `[IMAGE file=...]` 引用。

要点:

- **Codex 的系统提示保留原文**(它定义了 Codex 的工作方式),外层加 `relay_role` 覆盖"你是谁、能做什么"。
- 对 Codex 系统提示中"你可以直接运行命令"等表述,以 `relay_role` 明确"所有动作都通过 tool_calls 请 Codex 执行"来消解冲突。
- 工具结果过长时截断(可配,默认单条 32 KB,保留头尾)。
- **整份提示硬上限 180,000 字节**(S0 实测 agy 对约 190,000 字节以上的 stdin 消息直接截断并回复"消息被截断")。超出时从最旧的工具结果开始截短到 1 KB(最新一条工具结果保持原样),仍超出则省略最旧的对话项,并在转录稿开头加一条说明;日志记 `conversation cut to fit agy input limit`。Codex 配置片段同时设 `model_context_window = 64000`、`model_auto_compact_token_limit = 50000`,让 Codex 先于网关压缩历史(Codex 按我们回报的 usage 计算,其中含 agy 自身约 11k 的系统提示)。(T12 实现于 `src/prompt/render.ts`)
- 若 Spike 显示 stdin 单行长度有上限,改为:提示写入隔离目录的 `prompt.md`,stdin 只发"请阅读 prompt.md 并按 schema 回答"(这会要求 agy 使用只读文件工具,需评估)。[待 Spike]

### 6.2 工具调用 JSON 契约(M3/M4)

通过 `--json-schema <file>` 让 agy 在最终 `result.structured_output` 中给出:

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["message", "tool_calls"],
  "properties": {
    "message": { "type": "string", "description": "给用户看的文字;调用工具时可简述意图或留空" },
    "tool_calls": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["name", "arguments_json"],
        "properties": {
          "name": { "type": "string", "enum": ["exec_command", "write_stdin", "view_image", "..."] },
          "arguments_json": { "type": "string", "description": "该工具参数的 JSON 字符串" }
        }
      }
    }
  }
}
```

设计取舍:

- `arguments_json` 用字符串而非嵌套对象,避免把每个工具的参数 schema 合成进一个大 schema(Gemini 结构化输出对复杂 `oneOf` 支持不稳定)。校验由 M4 用 ajv 按工具原始 schema 完成。
- `name` 的 `enum` 每次请求按白名单动态生成(schema 文件按内容哈希缓存在隔离目录)。

解析与校验流程(M4):

1. `result.status !== 'SUCCESS'` → 失败(区分可重试与不可重试,额度/登录类不可重试)。
2. 优先取 `structured_output`;缺失则从 `response` 中宽松提取第一个 JSON 对象(处理 ```json 代码块)。
3. 校验:顶层 schema → 每个 `name` 在工具表内 → `arguments_json` 可解析 → 符合该工具参数 schema。
4. 失败 → 重试(默认最多 1 次),`repairNote` 附上具体错误,例如"`exec_command` 缺少必填字段 `cmd`"。
5. 仍失败 → `degraded=true`,把 `response` 原文作为 assistant message 返回,让 Codex 会话继续,用户可以重新表述。

`call_id` 由网关生成(`call_<uuid>`),下一轮 Codex 带回时用于在转录稿中配对。

实现说明(T5):

- 宽松接受常见偏差:`structured_output` 是 JSON 字符串、`arguments_json` 给成对象或二次编码的字符串、用 `arguments` 作键、无参工具给空串、`tool_calls` 为 `null`。校验通过后 `argumentsJson` 统一重新序列化。
- `allowParallel=false` 时 schema 带 `maxItems: 1`,解析器也拒绝多个调用;没有可用工具时 `maxItems: 0`。
- `classifyAgyFailure(result)` 给出 `kind` 与对应的 `RelayErrorCode`(`auth_required`/`quota_exhausted`/`unknown_model`/`agy_failed`),供 core 在放弃时抛出;错误文案的匹配规则集中在 `src/contract/classify.ts`,Spike 拿到真实文案后只改这一处。`INVALID` 状态和退出码 2 不重试。
- 参数 schema 无法被 ajv 编译时跳过该工具的参数校验(不拦截调用);未知 `$schema` 会被忽略。
- `degradedDecision(result)` 优先使用 JSON 里的 `message`,避免把原始 JSON 显示给用户。

### 6.3 工具白名单(M3)

默认暴露顶层 `function` 工具 `exec_command`、`write_stdin`、`view_image`、`update_plan`(若存在),以及 Computer Use / Browser Use 插件背后的 MCP 服务器(`mcp__node_repl.*`、`mcp__cua_repl.*`,外加去掉 `mcp__` 前缀的同名写法)。默认不暴露:

- 其他 `namespace` 工具(`multi_agent_v1`、`goals`、`message_user`、用户自己配置的 MCP 服务器):子代理会成倍增加请求量,其他 MCP 工具会让提示变长。要启用某个 MCP 服务器,在 `tools.allow` 里加 `"mcp__<server>.*"`。命名空间函数的调用格式已用 Codex 0.178 验证(§2.3)。
- `web_search`:这是 OpenAI 服务端工具,网关无法执行。

白名单可在配置中调整。被过滤掉的工具不出现在提示里,也不在 `enum` 中。

实现说明(T9):白名单**只在 relay-core 应用一次**(`core.prepare()` 调用 prompt 模块的 `applyToolAllowlist`,支持 `ns.*`);codec 解码时不传 `toolAllow`,保留全部函数工具。被过滤的工具名记在 `request received` 日志的 `droppedTools` 里。提示和契约里 namespace 工具用扁平名 `ns.fn`;codec 输出 `function_call` 时拆成 `namespace` + `name`(§2.3)。

### 6.4 模型与推理强度映射

> S0 实测(agy 1.5.32):模型 ID 自带强度后缀,例如 `gemini-4-hydrogen-medium`、`gemini-4-neon-high`;`--model` 必须用完整 ID,plan 模式下不传会直接报错。默认模型建议 `gemini-4-hydrogen-medium`(用户实测较快)。可用列表里还有 `claude-*-5-5-*` 和 `gemini-pro-orchestrator-*`。


- 配置表 `models: { "<codex 模型名>": { agyModel: "<agy models 中的名称>", effort?: "..." } }`。查找顺序:精确名称 → `"*"` 条目(默认模型)→ 原样传给 `--model`。名称本身就是带等级后缀的 agy 模型 ID(`-low/-medium/-high/-xhigh`)时跳过 `"*"`,直接使用(`codex-use` 写的 Codex 模型目录用的就是这种名字)。agy 不认识会直接报错(不会静默回退)。
- **等级后缀优先于 `--effort`**:agy 拒绝 `--model gemini-4-hydrogen-medium --effort low`(`conflicts with --effort=low`)。目标模型带后缀时,effort 换成对应后缀(none/low→low,medium,high,xhigh/max→xhigh),不再传 `--effort`;不带后缀的模型仍传 `--effort`。ACP 后端从后缀得到 thought_level。
- `agy-relay codex-use` 另写一个 Codex 模型目录(`model_catalog_json`,`src/ops/codex-catalog.ts`):每个 agy 模型族一项,slug 是默认等级的完整 ID,`supported_reasoning_levels` 是该族在 `agy models` 里有的后缀;其余字段沿用 Codex 0.178 对未知模型的回退元数据(含同一份 base instructions),所以 Codex 发出的请求与此前实测的一致。
- **总是传 `--model`**:S0 实测 plan 模式缺少模型会以 3 退出(`plan model not specified`)。建议在配置里写 `"*": { "agyModel": "<agy models 里的名字>" }`。
- `reasoning.effort` 若存在则覆盖配置中的 effort。

### 6.5 上下文策略(M7,ADR-004)

- **MVP:全量回放**。Codex `store=false`,每次请求都带完整历史,网关直接渲染整份转录稿,每次新开 agy 对话。简单、无状态、Codex 的自动压缩(compaction)天然兼容。代价:每步都重复发送 ~20 KB 系统提示加历史,额度消耗与延迟随轮数增长。
- **P2:增量复用**。以 `sessionKey` 绑定一个 agy `conversation_id`;记录上次已发送的 input 前缀哈希。若新请求的 input 以旧前缀开头,只发送新增部分(工具结果 + 新用户消息),并用 `--conversation <id>`(或常驻进程)续接;前缀不匹配(压缩、编辑、分叉)则回退到全量回放并新开对话。

### 6.6 隔离与守卫(M6,ADR-003)

多层防御,按可靠性排序:

1. **隔离工作目录**:`cwd` 为 `%LOCALAPPDATA%\agy-relay\ws\<sessionKey>`,目录里只有网关放进去的文件(schema、图片)。不传 `--add-dir`。即使 agy 执行了工具,也碰不到用户仓库。
2. **执行模式**:`--mode plan`,且**必须同时传 `--model`**(S0 实测:plan 模式缺少模型时报 `plan model not specified` 并以 3 退出)(只读调研工具 + 先出计划);绝不传 `--dangerously-skip-permissions`。headless 下需要批准的动作会被"软拒绝",并记录在 `result.denied_actions`。注意 `-p` 不指定模式时默认是会自动批准工作区编辑的 `auto`,所以**必须显式指定**。
3. **`--sandbox`**:开启终端沙箱限制。
4. **`--settings <file>`**:写入 `agentMode: "plan"` 以及 Spike 确认可用的 deny 规则。注意未知键会让 agy 直接以 exit 1 报 "unknown setting" 退出,所以只能写 Spike 验证过的键。MVP 默认不传。[待 Spike:确认键名]
5. ~~`--disable-slash-commands`~~:**不使用**。S0 实测(agy 1.5.32)它会让 `--mode plan` 失效(plan 本质是 `/plan` 前缀)。改由 M3 保证渲染后的提示不以 `/` 开头(在 `relay_role` 段之前没有任何用户文本)。
6. **提示约束**:`relay_role` 段落。
7. **事件审计**:`step_type == "tool"` 的事件全部记录;可配置策略 `warn`(默认,只记录)或 `abort`(杀进程并重试)。白名单内的只读工具(例如读取隔离目录里的图片)不算违规。
8. **全局规则污染** [待 Spike]:agy 会从全局、祖先目录、工作区加载规则和自定义配置;隔离目录放在没有规则文件的路径下,并检查 `init.tools` 与日志中是否加载了用户的全局规则。

### 6.7 保活与流式(M9/M10)

- 发送 `response.created` 后立即开始保活:每 10 秒一个 `response.in_progress`。
- MVP 不做 token 级流式:agy 的 `text_delta` 是 JSON 片段,等 `result` 后一次性输出 message 的全文(一个 delta)。
- P2 可选:增量解析 JSON,在 `message` 字段内容到达时实时转发 delta。

实现说明(T9/T10):

- `createRelayCore()`(`src/core/relay.ts`):`prepare(body, headers)` 解码并校验,失败抛 `RelayError('bad_request')`,HTTP 层在发出任何字节前回 400;`run(prepared, send, signal)` 先发 `response.created` 并开始保活,然后排队拿并发名额(排队期间也有保活),准备隔离目录,进入"渲染 → agy → 审计 → 解析"循环。
- 重试:契约失败(`invalid_output`)带 `repairNote` 重试;agy 可重试错误不带 note 重试;守卫 `abort` 杀进程后带更强的禁止说明重试;都用同一个 `contract.maxRetries` 上限。用完后:契约失败降级为纯文本,agy 错误返回 `response.failed`(`server_error`,Codex 会重试整个请求),守卫中止返回 `guard_abort`。致命错误(额度、登录、未知模型、`AGY_ERROR.retryable=false`)不重试。
- `usage` 为所有尝试之和。隔离目录先释放、再交出并发名额,避免同一会话的下一个请求写进正在删除的目录。
- `send` 抛错或 HTTP 断开都视为客户端离开:abort 传给后端,杀 agy 进程树,不再发事件。
- 组装点是 `src/http/server.ts` 的 `listen()`:`OneShotBackend` 的 `checkArgs` 接 guard 的 `assertSafeAgyArgs`,每次启动 agy 前再检查一遍 argv;启动时后台跑 `agy login --status`,未登录只打警告。CLI 入口 `src/cli.ts` 是唯一把 ops 和 http 接起来的文件。
- 端点:`POST /v1/responses`、`GET /v1/models`(配置别名 + `agy models`,缓存 5 分钟,失败时只列别名)、`GET /relay/usage`(`agy usage` 子命令,缓存 60 秒;网关从不传 `-p`)、`GET /healthz`(无需密钥)。

### 6.8 图片(M8,M3)

> S0 实测:stream-json 图片块直接报错 `stream input content block type "image" is not supported (only "text")`;图片文件放进工作目录后,plan 模式下 agy 用 `read_file` 读图并正确识别。因此采用方案 A;ACP 后端(T17)声明 `promptCapabilities.image=true`,可直接发图片块。


- 来源:`input` 中 user 消息的 `input_image`,以及 `view_image` 工具结果里的 `input_image`(data URL)[已验证格式]。
- stream-json 输入只接受文本块,其他块类型会让会话直接报错退出。方案 A:解码后写入隔离目录 `img/<sha256>.png`,在转录稿中写 `[IMAGE file=img/xxx.png]`,让 agy 用只读的文件查看工具读取(守卫白名单允许)。方案 B:ACP 后端若声明 `promptCapabilities.image`,直接发送图片块。[待 Spike 决定]
- 默认只保留最近 N 张图片(可配,默认 3),更早的替换为文字占位,控制上下文与额度。

实现说明(T15):`src/media` 的 `prepareImages(req, cwd)` 在每次请求准备好隔离目录后,把 user 消息和工具结果里的图片解码写入 `img/<sha256 前 32 位>.<扩展名>`(按内容去重,支持 png/jpeg/gif/webp,单张上限 20 MB),转录稿里写相对路径和绝对路径。只有确实保存了图片时,`output_rules` 才加一条"可以打开这些图片文件,且只能打开这些"。守卫对隔离目录内的 `read_file` 不告警(运行时名称,S0 第 2 次实跑)。隔离目录在请求结束时连同图片一起删除。

### 6.9 配额与并发

- 并发上限默认 1(全局信号量),多余请求排队;排队超时返回 `rate_limit_exceeded`。
- `GET /relay/usage` 调用 `agy -p "/usage" --output-format json`(官方给出的查询方式),结果缓存 60 秒。
- 每个请求记录 `usage`(注意 agy 的 usage 是会话累计值;一次性模式下每次都是新会话,等于单次值)。

### 6.10 Windows 细节

- 用 `child_process.spawn(agyPath, args, { shell: false, windowsHide: true })`,不经过 cmd/PowerShell,避免引号丢失;JSON 参数一律写文件后传路径。
- `windowsHide: true` 加上全部 stdio 是管道,libuv 会用 `CREATE_NO_WINDOW` 启动 agy,agy 及其继承控制台的子进程都不显示窗口。例外是 agy 的后台自动更新:它以 `DETACHED_PROCESS` 启动 `agy --bg-updater`,后者会新开一个可见控制台(闪一下黑框,最多每 15 分钟一次)。因此网关在 Windows 上给 agy 子进程设置 `AGY_CLI_DISABLE_AUTO_UPDATE=true`(用户已设置该变量时保留用户的值)。
- stdout 按 UTF-8 解码,按 `\n` 切行并去掉 `\r`;对超长行(>10 MB)设上限防止内存爆掉。
- 杀进程树:`taskkill /PID <pid> /T /F`;非 Windows 用进程组 `kill(-pid)`。
- `agy.exe` 路径:配置项 → `where agy` → 常见安装路径。
- 隔离目录路径避免空格与非 ASCII 字符(早期 agy 版本对此是否敏感待验证)。

### 6.12 ACP 后端(T17,实验)

配置 `"agy": { "backend": "acp" }` 时,组合根改用 `AcpBackend`(`src/backend/acp.ts`),其余模块不变。

- **进程**:一个常驻 `agy acp` 进程(工作目录为 `<tmp>/agy-relay-util`,不是用户仓库),首次请求时启动并 `initialize`(协议版本 1,声明不提供 fs 与 terminal 能力)。空闲 10 分钟或用满 100 个会话后关闭,下次请求再启动;网关关闭时一起关掉。进程意外退出时,本次请求得到 ERROR 结果(带 stderr),下次请求换新进程。
- **每个请求一个会话**:`session/new {cwd: 隔离目录, mcpServers: []}` → plan 模式用 `session/set_mode` → 选模型 → `session/prompt`(一个文本块,以 `/` 开头时加前缀)→ 收 `session/update` → 结果 `{stopReason, usage}` → `session/close`(agy 声明了 `sessionCapabilities.close`)。
- **事件映射**:`agent_message_chunk` → `agent_response` 步骤;`tool_call`/`tool_call_update` → `tool` 步骤(工具名优先取 `_meta` 里的名字,否则 `read` 记为 `read_file`,其他记为 `acp_<kind>`,守卫照常审计);`usage_update` 的 `_meta.antigravity.turnUsage` 作为用量后备。`response` 取最后一条 agent 消息,契约模块从文本中解析 JSON(ACP 没有 `--json-schema`,提示本身已写明 JSON 格式)。
- **权限**:`session/request_permission` 一律选拒绝项(`reject_once`,没有就回 `cancelled`),并记入 `deniedActions`;唯一例外是所有位置都在本会话隔离目录内的 `read`(读网关保存的图片,§6.8)。
- **取消**:Codex 断开、超时或守卫中止时发 `session/cancel`,5 秒内没结束就杀掉整个进程。
- **模型**:agy 在 `session/new` 里给出两种方式:`configOptions` 的 `model`(系列名,如 `gemini-4-hydrogen`)+ `thought_level`(`low`/`medium`/`high`/`xhigh`),以及 `models.availableModels`(完整 ID)。网关把完整 ID 拆成系列 + 强度,用 `session/set_config_option` 设置;agy 拒绝时退回 `session/set_model`;agy 没提供的模型直接以 "unknown model" 结束,不发提示。`effort` 映射到 `thought_level`(`none`→`low`,`max`→`xhigh`)。
- **与一次性模式的差别**:没有 `--sandbox`、`--settings`、`--json-schema`;隔离靠空的隔离目录、拒绝所有权限请求和守卫审计。`agy.extraArgs` 不生效。

已验证(S0 第 2 次实跑,`test/fixtures/agy/1.5.32/acp-hello.log.json`):`initialize`、`session/new` 的结果、纯文本一轮的更新序列与 `session/prompt` 结果。**未验证**:`set_mode`/`set_config_option`/`set_model` 是否生效、`tool_call` 的字段、是否发 `request_permission`、`session/cancel`、`session/close`。测试用 fake-agy 的 `acp` 场景(`test/kit/fake-agy/README.md`)。

### 6.11 安全

- 只监听 `127.0.0.1`;启动时若未提供密钥则生成随机密钥并打印配置片段。
- 日志不记录 `authorization` 头;`--log-prompts` 关闭时只记长度和哈希。
- 网关从不读取 `~/.gemini` 下的任何凭据文件。

---

## 7. 配置(M11)

`agy-relay.config.json`(或环境变量覆盖):

```json
{
  "listen": { "host": "127.0.0.1", "port": 8787 },
  "apiKeyEnv": "AGY_RELAY_KEY",
  "agy": { "path": "agy", "backend": "oneshot", "mode": "plan", "sandbox": true, "timeoutMs": 600000, "extraArgs": [] },
  "models": { "gemini-3.1-pro": { "agyModel": "<agy models 输出中的名称>" } },
  "tools": { "allow": ["exec_command", "write_stdin", "view_image", "update_plan", "mcp__node_repl.*", "node_repl.*", "mcp__cua_repl.*", "cua_repl.*"] },
  "contract": { "maxRetries": 1, "toolResultMaxBytes": 32768 },
  "guard": { "onToolUse": "warn" },
  "concurrency": 1,
  "keepaliveMs": 10000,
  "record": { "enabled": false, "dir": "./recordings" },
  "logPrompts": false
}
```

---

## 8. 目录结构(规划)

```
agy-relay/
  src/{types,codec,prompt,contract,backend,guard,session,media,core,http,ops}/
  test/
    kit/fake-agy/          # 假 agy 可执行文件,按 fixture 回放 NDJSON
    fixtures/codex/        # 来自 docs/fixtures 的 Codex 请求
    fixtures/agy/          # Spike 录制的真实 agy 事件流
    unit/  integration/  e2e/
  spike/                   # 录制工具与 Spike 脚本
  docs/
```

---

## 9. 待确认问题(需要你的 Windows 机器)

详见 [测试与验证计划 §2](03-test-and-validation-plan.md#2-spike-s0必须先在用户本机完成)。最影响设计的几个:

1. `--mode plan` 在 headless 下是否真的拦住写文件和执行命令?`denied_actions` 是否如实反映?
2. `--json-schema` 是否稳定产出 `structured_output`?失败时是什么样子?
3. 一次性启动 agy 的冷启动耗时是多少(决定是否需要常驻进程)?第三方报告极简提示整轮约 18 秒。
4. stdin 单条消息能否承载 50 KB 以上的提示?
5. agy 是否会加载用户全局规则 / 仓库的 AGENTS.md?隔离目录能否避免?
6. agy 的 ACP 服务端是否支持图片块、是否会发 `session/request_permission`?(S0:`promptCapabilities.image=true`;纯文本一轮没有权限请求;其余见 §6.12 未验证项)
7. 额度耗尽时 `result.error` 的确切文案。
8. 系统提示开销:一次"只回答 hi"的调用,`usage.input_tokens` 是多少?
