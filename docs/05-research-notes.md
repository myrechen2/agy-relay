# 05 · 调研记录

日期:2026-12-16。网络资料可能随版本变化,实施前以 Spike 实测为准。

## 1. Codex CLI 自定义 provider

- 自定义 provider 写在 `~/.codex/config.toml` 的 `[model_providers.<id>]`,字段包括 `base_url`、`env_key`、`wire_api`、`http_headers`、`query_params`、`request_max_retries`、`stream_max_retries`、`stream_idle_timeout_ms`、`auth`(命令式取 token)等。项目级 `.codex/config.toml` 会忽略 provider 设置。来源:[Codex Advanced Configuration](https://learn.chatgpt.com/docs/config-file/config-advanced)
- `wire_api = "chat"`(Chat Completions)已在 2026 年移除,自定义 provider 只能用 `responses`,写 chat 会在启动时报错。来源:[DEV: Codex CLI dropped chat-wire](https://dev.to/creeta/codex-cli-dropped-chat-wire-opencodex-picks-up-the-routing-2emb)、[deprecation notice commit](https://forge.lthn.ai/core/core-agent-ide/commit/43e6e75317bf3c31e9fcffcce533a56ad01495cb)
- MCP 服务器配置(备用,本方案暂不需要):`startup_timeout_sec` 默认 10 秒,`tool_timeout_sec` 默认 60 秒。来源:[Codex MCP](https://learn.chatgpt.com/docs/extend/mcp.md?surface=cli)

### 1.1 实测(Codex CLI 0.178.0,本项目容器内)

详见 [测试计划 §1](03-test-and-validation-plan.md#1-已完成的验证codex-侧2026-12-16) 与 `docs/fixtures/codex-0.178/`。补充观察:

- 首轮请求体约 41 KB,其中 developer 系统提示约 17 KB、技能说明约 5 KB。
- 未提供模型元数据时 Codex 打印 "Model metadata for `agy-gemini` not found. Defaulting to fallback metadata",工具集里没有 `apply_patch`。是否可以通过配置提供模型元数据(上下文窗口、apply_patch 工具类型)待查,`model_context_window` 至少可以设置。
- `codex exec` 在 stdin 非 TTY 时会等待 stdin 关闭,脚本中需 `</dev/null`。

## 2. Antigravity CLI(agy)headless 接口

来源:[官方 Headless 文档](https://antigravity.google/docs/cli/headless/)、[Untether 的 stream-json 速查(基于 agy 1.3.1–1.5.25 实测)](https://littlebearapps.com/help/untether/antigravity-stream-json-cheatsheet/)、[执行模式文档](https://antigravity.google/docs/cli/modes.md)、[agentic-hive PR #51](https://github.com/OthavioH/agentic-hive/pull/51)、[SASE agy provider](https://sase.sh/reference/providers/agy/)

- **输出格式**:`text`、`json`(结束时一个信封)、`stream-json`(NDJSON,每行带 `event` 字段:`init`、`step_update`、`result`,以及斜杠命令的 `command_result`;没有单独的 `error` 事件)。
- **`init`**:`conversation_id`、`cwd`、`tools`(很长的列表)、`permission_mode`(默认 `request-review`,`--dangerously-skip-permissions` 时为 `always-proceed`)、`model`(仅在传了 `--model` 时)。
- **`step_update`**:`step_index`、`state`(ACTIVE/DONE/ERROR)、`step_type`(`user_input`、`agent_response`、`tool`、`subagent`、`system_message`、`checkpoint`、`finish`)、`text_delta`、`usage`、`tool_name`、`tool_info`。
- **`result`**:`conversation_id`、`status`、`response`、`error`、`usage`(input/output/thinking/cache_read/total)、`denied_actions`、`structured_output`、`num_turns`、`duration_seconds`。usage 等是会话累计值。
- **stdin 输入**:`--input-format stream-json` 需配合 `--output-format stream-json`;每行 `{"event":"user","message":{"content":...}}`;**只接受文本块**,其他块类型直接报错退出(exit 1);`control_request` 退出码 2;斜杠命令返回 ERROR。此模式下传 `-p` 的提示会被丢弃;写完要关闭 stdin。轮中写入的消息排队,不会打断当前轮。
- **`--json-schema`**:可传字符串、文件路径或基本类型名;解析结果在 `structured_output`;stream-json 模式只作用于最终 `result`;Windows PowerShell 5.1/cmd 下内联 JSON 会丢引号,要用文件路径。底层通过一个 `finish` 工具实现。
- **退出码**:0 成功(包括被权限拦截而停止的轮次);1 错误(未登录、模型名错误、被中断);2 命令行或输入违规;3 轮级失败(changelog 提到,未见实测)。
- **权限**:headless 下没有交互;需要批准而得不到的动作会被软拒绝,运行继续并以 0 退出。`-p` 未设置 `agentMode` 时默认 `auto`(1.5.7 起),会自动批准工作区编辑和安全命令。`plan` 模式使用只读的搜索与查看工具,并在写代码前先出计划;文档没说明 plan 下命令行为。
- **settings**:`--settings` 接受内联 JSON 或文件路径;未知键会让 agy 以 exit 1 报 "unknown setting" 退出(agentic-hive 实测,传 `mcpServers` 失败)。
- **性能**:agentic-hive 实测一个极简提示整轮约 18 秒。
- **版本**:stream-json 在 1.1.15 之前有非 ASCII 增量损坏问题。未知会话 ID 在 1.5.20 之后返回 ERROR,之前会静默新开对话。
- **配额查询**:官方推荐 `agy -p "/usage"`。

### 2.1 ACP

- `agy acp` 启动 Agent Client Protocol stdio 服务端。官方员工把 ACP 适配器描述为面向"完整代理编辑器集成"。
- 员工答复(论坛,staff 标记):不存在受支持的零工具、纯文本模式;`_meta.agy.enabledTools` 是内部字段,不能关掉核心组件;全局、祖先目录和工作区的规则与自定义配置都会被加载,`GEMINI_HOME` 或空 `cwd` 都不是有保证的隔离边界。来源:[论坛帖 186726](https://discuss.ai.google.dev/t/official-acp-1-3-0-supported-consultation-only-controls-on-an-individual-google-ai-pro-account/186726)

## 3. 条款与政策

- **Antigravity 附加条款第 6 条**(官方页面,无日期标注;第三方记录其最新措辞修改于 2026-12-04):禁止 (a) 在官方运行时之外直接使用其凭据;(b) 修改或绕过运行时,**或把 harness 改造成外部代理循环或推理后端的原始模型代理**;(c) 跨用户共享或转售额度。允许:通过受支持接口运行未修改的 harness,如第三方 UI(ACP)、作为其他 harness 的工具或子代理被调用、headless CLI、受支持的扩展机制。违规后果:暂停 Antigravity 使用权,可申诉,不影响整个 Google 账号。来源:[Antigravity Terms](https://www.antigravity.google/terms)、[InfoWorld 2026-12-02](https://infoworld.com/article/4255695/google-limits-antigravity-bans-to-the-coding-tool-spells-out-banned-agent-setups.html)、[Sulat 2026-12-01](https://news.sulat.com/2026/12/01/antigravity-terms-update/)、[第三方条款追踪](https://antigravityban.com/terms)
- **更早的员工答复**(2026-10-16):消费级计划下"在 Claude Code、Codex 等第三方代理中包装 agy"不被支持,即使是未修改的二进制作为本地子进程,也可能导致账号暂停或终止;建议改用 Gemini Enterprise 或 AI Studio API key。12 月的条款改写放宽了子代理/工具调用形态,但保留并明确了对"原始模型代理"的禁止。来源:[论坛帖 189905](https://discuss.ai.google.dev/t/clarification-on-consumer-plan-policy-for-invoking-official-agy-via-local-subprocess/189905)、[Convika 汇总](https://convika.com/blog/antigravity-cli-agy-p-terms-suspension/)

## 4. 备选路线(未采用,留档)

- **Gemini API key 后端**:Gemini 的 OpenAI 兼容层(`https://generativelanguage.googleapis.com/v1beta/openai/`)文档只列出 Chat Completions,未见 Responses API,因此仍需 Responses → Chat 的翻译层(可复用 LiteLLM 的 `/v1/responses` 桥接)。AI Studio 有免费额度。来源:[Gemini OpenAI compatibility](https://ai.google.dev/gemini-api/docs/openai)、[LiteLLM Codex 配置](https://docs.litellm.ai/docs/proxy/client_setup/codex_cli)
- **agy 作为 Codex 的 MCP 子代理**:条款明确允许,但 agy 保留自身工具,且 Codex 主循环仍需另一个模型。

## 5. 用户补充的两个"坑"及本设计的回应

| 坑 | 本设计的处理 |
|---|---|
| 1. 必须禁用 agy 自身的工具执行,否则与 Codex 抢着改文件 | 同意,但只靠系统提示不够(官方确认没有零工具模式)。主防线是让 agy 在看不到用户仓库的空目录中运行,再叠加 plan 模式、沙箱、settings、提示和事件审计(ADR-003) |
| 2. 多模态图片:网关要把 Base64 截图落盘喂给 agy | 方向正确,但 stream-json 输入只接受文本,需要让 agy 用只读工具读图,或改走 ACP 图片块,待 Spike。Codex CLI 不做桌面控制,它的图片来自 `view_image` 和用户粘贴,优先级排在 P2(设计 §6.8) |
