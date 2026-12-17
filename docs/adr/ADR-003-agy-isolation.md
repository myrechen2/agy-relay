# ADR-003 · 禁用 agy 自身工具执行:结构隔离为主,提示约束为辅

- 状态:已接受(2026-12-16,依据 S0 第 2 次实跑)
- 日期:2026-12-16

## 背景("双代理冲突")

agy 本身是完整的编码代理,自带 `run_command`、`view_file`、`write_to_file`、`replace_file_content`、`grep_search`、`search_web`、`invoke_subagent` 等工具。如果它在用户仓库里运行并自己动手,会和 Codex 同时改同一批文件。

官方论坛的员工答复明确:**不存在受支持的"零工具、纯文本"模式**,`_meta.agy.enabledTools` 等内部字段也不能关掉核心组件。因此"只靠系统提示让它别动手"是不可靠的,而且提示词无法阻止它读取目录、加载规则。

## 决策

多层防御,前面的层不依赖模型是否听话:

1. **隔离工作目录(主防线)**:agy 的 `cwd` 是网关专用的空目录(`%LOCALAPPDATA%\agy-relay\ws\<session>`),不传 `--add-dir`。用户仓库对 agy 不可见,代码内容只以文本形式出现在提示中(来自 Codex 的工具结果)。
2. **显式 `--mode plan`,并总是传 `--model`**(S0:缺模型时 plan 模式直接报错):`-p` 未指定模式时默认是 `auto`(会自动批准工作区编辑),必须显式覆盖。绝不使用 `--dangerously-skip-permissions`。headless 下无法获得批准的动作会被软拒绝并记入 `denied_actions`。
3. **`--sandbox`**:终端沙箱限制。
4. **`--settings`**:`agentMode: "plan"` 加 deny 规则(键名待 Spike 确认),MVP 默认不启用。
5. ~~`--disable-slash-commands`~~:S0 实测会让 `--mode plan` 失效,**不使用**;改由提示渲染保证文本不以 `/` 开头。
6. **提示约束**:明确"你是模型端点,所有动作通过 tool_calls 交给 Codex"。
7. **事件审计**:监控 `step_update` 中 `step_type == "tool"` 的事件,默认记录告警,可配置为中止并重试。

## 备选

- 只用提示约束:不可靠,拒绝。
- ACP 后端拒绝所有 `session/request_permission`:控制力最强,但只有需要批准的工具才会触发请求,只读工具仍会执行;复杂度高。作为 ADR-001 的后续选项保留。
- 修改 agy 二进制或拦截其网络:违背项目初衷(ADR-000 的约束),拒绝。

## 后果

- agy 可能仍会在隔离目录里做只读操作(例如列空目录),浪费少量时间和额度,但不会影响用户文件。
- 需要图片时,图片文件放进隔离目录供 agy 只读查看,审计白名单允许这一类读取。
- 若 Spike 发现 plan 模式下 agy 不输出 `structured_output`(例如只给计划),退回 `default` 模式 + 隔离目录 + 审计。

## 修订记录

- 2026-12-16:根据 [S0 第 1 次实跑](../spike/S0-run1-2026-12-16.md),取消第 5 层 `--disable-slash-commands`,第 2 层增加"必须传 `--model`",第 4 层默认不启用。`init.tools` 实测有 60 个工具(含 `run_command`、`write_to_file`、`replace_file_content`、`multi_replace_file_content`、`sed_file`、`notebook_edit`、`browser_*`、`generate_image`),审计名单以此为准。
- 2026-12-16(第 2 次实跑,[记录](../spike/S0-run2-2026-12-16.md)):`--mode plan` 实测能拦住工作区写入,命令在 headless 下全部被自动拒绝(`denied_actions` 记录 `command`),配合 `--json-schema` 时模型按契约输出、自己不调用工具。工作目录里的 `AGENTS.md`/`GEMINI.md` 会被加载,空目录下没有加载任何规则,所以隔离目录必须保持干净。已知副作用:plan 模式会往 agy 自己的 brain 目录写 `implementation_plan.md`,不带 schema 时可能用"请批准计划"代替回答。审计把 brain 目录下的写入视为预期行为(只记录),工作区之外的其他写入仍告警。运行时工具名是 `write_file`/`read_file`/`run_command`,与 `init.tools` 里的 `write_to_file`/`view_file` 不同,两套名字都要识别。
