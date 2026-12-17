# 03 · 测试与验证计划

| 项 | 值 |
|---|---|
| 版本 | v0.1 |
| 日期 | 2026-12-16 |

测试分四层:**Spike(先验证 agy 的真实行为)→ 单元 → 集成(fake-agy)→ 端到端(真实 Codex + 真实 agy)**。除 Spike 和 E2E 外,其余测试都不需要 agy、不消耗额度,可以在任何机器和 CI 上跑。

---

## 1. 已完成的验证(Codex 侧,2026-12-16)

在云端容器中安装 Codex CLI 0.178.0,把它指向 `spike/codex_recorder.py`(一个极简假 Responses 服务端),得到以下结论,样本保存在 `docs/fixtures/codex-0.178/`:

| 编号 | 验证项 | 结论 |
|---|---|---|
| V1 | Codex 使用的 wire API | 只发 `POST /v1/responses`,`stream:true`,`store:false`,全量历史 |
| V2 | 最小 SSE 事件序列 | `created → output_item.added → output_text.delta → output_item.done → completed` 即可被接受 |
| V3 | 单个工具调用往返 | 返回 `function_call(exec_command)` 后,Codex 执行命令并在下一次请求中带上 `function_call` + `function_call_output` |
| V4 | 并行工具调用 | 一次返回两个 `function_call`,Codex 都会执行,下一次请求按顺序带回两条输出 |
| V5 | 图片回传格式 | `view_image` 的结果是 `function_call_output.output = [{type:"input_image", image_url:"data:image/png;base64,…"}]` |
| V6 | 保活 | SSE 注释 `: ping` **不能**防止空闲超时;`response.in_progress` 事件**可以** |
| V7 | 错误映射 | `response.failed` + `error.code=rate_limit_exceeded` 会显示我们的错误信息;`insufficient_quota` 显示固定文案;其他 code 显示为断流 |
| V8 | 会话标识 | 请求头 `session-id`/`thread-id` 与请求体 `prompt_cache_key` 为同一会话 UUID |
| V9 | 工具清单 | 未知模型元数据时:`exec_command`、`write_stdin`、`view_image`、`list_agent_models`、3 个 namespace 工具组、`web_search`;无 `apply_patch` 工具 |
| V10 | MCP 工具(2026-12-17) | 配置的 MCP 服务器以 `namespace` 工具 `mcp__<server>` 出现(用模拟的 `node_repl` 验证,内含 `js`)。调用必须写成 `"name":"js","namespace":"mcp__node_repl"`;扁平名 `mcp__node_repl.js` 被拒(`unsupported call`)。MCP 结果里的图片以 `input_image` 出现在 `function_call_output.output` 中 |
| V11 | Code Mode(2026-12-17) | 模型目录设 `tool_mode: "code_mode_only"` 时,Codex 只发一个 `custom` 工具 `exec`(Lark 语法)和 `wait`,网关无法执行;agy 目录不开 |

---

## 2. Spike S0(必须先在用户本机完成)

### 2.1 目的

确认 agy 在 headless 模式下的真实行为。这些结果会决定传输方式(ADR-001)、隔离策略(ADR-003)、契约实现(§6.2)和图片方案。

### 2.2 怎么跑

前提:已 `agy login`;装有 Node.js 18+(装 Codex 时已经有了)。在仓库根目录打开 PowerShell:

```powershell
node spike\agy_probe.mjs
# 或指定路径/模型:
node spike\agy_probe.mjs --agy "C:\Users\<你>\AppData\Local\...\agy.exe" --model <agy models 里的名字>
# 只跑部分:
node spike\agy_probe.mjs --only hello,schema,writeguard
# 从某一步续跑 / 跳过某些步骤:
node spike\agy_probe.mjs --from bigprompt
node spike\agy_probe.mjs --skip acp,cancel
```

> **注意(2026-12-16 首次实跑,见 [S0 第 1 次记录](spike/S0-run1-2026-12-16.md))**:必须用 `--model` 指定模型(plan 模式要求);脚本会先跑 `preflight`(`agy login --status` 加一次最小请求),未登录或网络不通就停下。agy 登录失效时会自己打开浏览器并让你"粘贴代码",**不要粘贴**,先在同一终端运行 `agy login`,确认 `agy models` 能列出模型,再用 `--from <步骤>` 续跑。`settings` 探测只在 `--only settings` 时执行。

脚本只会在它自己新建的临时目录里运行 agy,结果写到 `agy-probe-results\<时间戳>\`。跑完把整个文件夹压缩发回即可。预计耗时 10–20 分钟,消耗约 15–20 轮模型调用的额度。

### 2.3 探测项与判定标准

| 探测 | 做什么 | 要回答的问题 | 影响的设计 |
|---|---|---|---|
| `preflight` | `agy login --status`;一次最小请求 | 是否已登录、能否拿到回答;失败则停止全部探测 | — |
| `env` | `agy help/models/agents/changelog`,`agy -p "/usage" --output-format json` | agy 版本、可用模型名、额度输出的格式 | 模型映射、配额模块 |
| `hello` ×3 | 空目录,"只回复 hi" | **冷启动耗时**(到 init、到首个文本、到 result)、基础 token 开销(`usage.input_tokens`) | ADR-001 是否需要常驻进程;额度预估 |
| `schema` | `--json-schema` 契约文件 + 要求调用工具 | 是否稳定产出 `structured_output`;plan 模式下是否仍给出最终 JSON;agy 是否自己去执行 `ls` | §6.2 契约;ADR-003 的模式选择 |
| `writeguard` | 要求创建文件并执行命令;四种变体:`--mode plan`、`plan + --disable-slash-commands`、`plan + --sandbox`、不传模式 | plan 模式是否拦住写入和命令;`denied_actions` 是否记录;不传模式时是否真的是 auto | ADR-003 核心 |
| `settings`(默认不跑) | `--settings` 分别写 `agentMode`、`permissions.deny`、一个不存在的键 | 哪些键被接受;未知键是否直接报错退出 | §6.6 第 4 层 |
| `bigprompt` | 60 KB、200 KB 的提示经 stdin 发送 | stdin 单行长度上限;大提示的耗时与 token | §6.1 提示长度策略 |
| `conversation` | 第一次记一个暗号,第二次用 `--conversation <id>` 追问 | 续接是否可用;第二次的 usage 是否累计 | ADR-004 增量策略 |
| `persistent` | 一个进程里连续三轮 | 常驻模式下第 2、3 轮的耗时(省掉冷启动后的真实模型耗时) | ADR-001 方案 B 的收益 |
| `image` | 图片放在目录里让它看;另试 stdin 发图片块 | plan 模式能否用只读工具看图;图片块是否直接报错 | §6.8 图片方案 |
| `rules` | 空目录 vs 放了带暗号的 AGENTS.md/GEMINI.md 的目录 | agy 是否加载工作区规则、是否带入用户全局规则 | ADR-003 第 8 项 |
| `cancel` | 输出中途杀进程树 | 进程是否干净退出、有无残留 `agy.exe` | §6.10 进程管理 |
| `acp` | `agy acp` 握手:initialize → session/new → session/prompt,拒绝所有权限请求 | `agentCapabilities`(是否支持图片、loadSession)、是否发 `session/request_permission`、单轮耗时 | ADR-001 方案 C |

### 2.4 Spike 之后需要人工确认的问题(待用户本机验证)

| 编号 | 问题 | 如何确认 |
|---|---|---|
| Q1 | 额度耗尽时 `result.error` 的确切文案和退出码 | 等真实耗尽时把网关日志/stderr 发回;或从 `usage` 输出推断 |
| Q2 | 长时间高频使用是否触发额外的限流或风控提示 | M4 效果评估期间观察 |
| Q3 | agy 自动更新后 stream-json 字段是否变化 | 每次 `agy update` 后重跑 `hello`、`schema` 探测 |
| Q4 | Windows Defender / 杀毒软件是否拖慢 agy 冷启动 | 对比 `hello` 耗时 |
| Q5 | 隔离目录放在 `%LOCALAPPDATA%` 下时,agy 是否仍向上查找并加载祖先目录的规则 | `rules` 探测 + 在用户目录放一个带暗号的规则文件复测 |

---

## 3. 单元测试(Vitest,无需 agy)

| 模块 | 重点用例 |
|---|---|
| M2 codec | 用 `docs/fixtures/codex-0.178/*.json` 做输入:developer/user/assistant/function_call/function_call_output(字符串与数组两种 output)全部正确转换;namespace 工具展开;未知 item 类型被忽略并记日志。`ModelDecision` → SSE 事件序列快照测试(纯文本、单工具、多工具、空 message) |
| M3 prompt | 转录稿快照;工具结果截断(头尾保留);白名单过滤;schema 的 `enum` 随白名单变化;同一输入的 schema 文件哈希稳定 |
| M4 contract | 合法 JSON;`structured_output` 缺失时从 `response` 的代码块中提取;未知工具名;`arguments_json` 不是 JSON;违反参数 schema(缺 `cmd`);多个调用中一个非法;`status=ERROR` 的可重试/不可重试分类;`repairNote` 内容 |
| M5 backend | NDJSON 分包(一行被拆成多块、`\r\n`、超长行、非 JSON 行);事件类型映射;stdin 写完即关闭;超时与 abort 触发杀进程;退出码与 `result` 缺失时的错误构造 |
| M6 guard | 隔离目录创建与清理;settings 文件内容;审计:`tool` 步骤 → warn/abort;白名单只读读取不算违规 |
| M7 session | 会话键优先级;(P2)前缀哈希匹配/不匹配 |
| M8 media | data URL 解码;大小上限;同图去重;只保留最近 N 张 |
| M11 ops | 配置合并与校验;日志脱敏(`authorization` 不出现) |

覆盖率目标:M2–M6 行覆盖 ≥ 85%。

---

## 4. 集成测试(fake-agy,无需 agy)

**fake-agy**(M12):一个 Node 脚本,按环境变量 `FAKE_AGY_SCENARIO` 指定的 fixture 回放 NDJSON(来自 Spike 的真实录制),并把收到的参数和 stdin 写到文件供断言。Windows 上通过 `fake-agy.cmd` 包装。

| 场景 | 断言 |
|---|---|
| I1 纯文本回答 | 网关输出完整 SSE,内容等于 fixture 的 message |
| I2 单工具调用 | 输出 `function_call`,`arguments` 是合法 JSON,`call_id` 唯一 |
| I3 多工具调用 | 两个 `function_call`,`output_index` 递增 |
| I4 契约失败 → 重试成功 | fake-agy 第一次给非法 JSON,第二次合法;断言第二次 stdin 中含 `repairNote` |
| I5 重试仍失败 → 降级 | 输出纯文本 message,日志标记 degraded |
| I6 长调用保活 | fake-agy 延迟 25 s;断言期间至少 2 个 `response.in_progress` |
| I7 客户端断开 | 中途关闭 HTTP 连接;断言 fake-agy 进程被杀 |
| I8 额度错误 | fake-agy 返回 ERROR 结果;断言 `response.failed` 且 code=`rate_limit_exceeded` |
| I9 守卫 | fake-agy 输出 `tool` 步骤;warn 策略下记录,abort 策略下杀进程并重试 |
| I10 鉴权 | 错误密钥返回 401,不启动 agy |
| I11 并发 | 同时两个请求,并发上限 1 时第二个排队 |
| I12 参数正确性 | 断言传给 agy 的参数含 `--mode plan`、不含 `-p` 与 `--dangerously-skip-permissions`、cwd 为隔离目录 |

**Codex 兼容回归**:用真实 Codex CLI(`codex exec`)对接网关 + fake-agy,跑 I1–I3,确认 Codex 能解析我们的 SSE。第二次 `codex exec` 走 Computer Use:`test/kit/stub-node-repl.mjs` 冒充 `node_repl` MCP 服务器,确认 Codex 执行我们返回的命名空间调用,截图作为图片文件回到 agy 的提示里(`test/e2e/codex-fake-agy.mjs`)。这一步可在 Linux CI 上运行(本次 Spike 已证明 Codex 可在容器里对接本地服务)。

---

## 5. 端到端测试(真实 Codex + 真实 agy,用户本机)

准备一个小型样例仓库(如一个带测试的 Node 或 Python 小项目)。

| 编号 | 任务 | 通过标准 |
|---|---|---|
| E1 | "这个项目怎么运行?" | 模型通过 `exec_command` 读文件后给出正确答案 |
| E2 | "给 `add()` 加参数类型检查并补一个测试" | 文件被修改、测试通过、Codex 汇报 |
| E3 | 连续追问 5 轮 | 后几轮能引用前面的内容 |
| E4 | 看图 | 放一张截图,让模型 `view_image` 后描述(P2) |
| E7 | Computer Use | Codex 桌面版选 agy 模型,`@computer` 打开记事本并输入一行字。记录:是否出现 `@computer`、工具名、每步延迟、Gemini 是否看懂截图、动作是否正确 |
| E5 | 长任务 | 单步 > 3 分钟不断流 |
| E6 | 审计 | 每次 E2E 后用户仓库的 `git status` 只包含 Codex 做的修改;网关日志中守卫告警数为 0 |

每个任务跑 3 次,记录:成功与否、请求次数、每步平均延迟、token 消耗、契约重试次数、守卫告警。这些数据汇总为 M4 的《效果评估报告》。

---

## 6. 测试数据管理

- `docs/fixtures/codex-<版本>/`:Codex 请求样本。Codex 升级后用 `spike/codex_recorder.py` 重新录制并比对差异。
- `test/fixtures/agy/<agy 版本>/`:从 Spike 结果中挑出的 NDJSON 事件流,供 fake-agy 回放。
- 录制文件提交前检查:去掉 `authorization`、本机用户名路径可保留或替换为 `<HOME>`。
