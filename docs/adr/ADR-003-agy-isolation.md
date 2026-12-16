# ADR-003 · 禁用 agy 自身工具执行:结构隔离为主,提示约束为辅

- 状态:提议(待 Spike S0 结果确认)
- 日期:2026-12-16

## 背景("双代理冲突")

agy 本身是完整的编码代理,自带 `run_command`、`view_file`、`write_to_file`、`replace_file_content`、`grep_search`、`search_web`、`invoke_subagent` 等工具。如果它在用户仓库里运行并自己动手,会和 Codex 同时改同一批文件。

官方论坛的员工答复明确:**不存在受支持的"零工具、纯文本"模式**,`_meta.agy.enabledTools` 等内部字段也不能关掉核心组件。因此"只靠系统提示让它别动手"是不可靠的,而且提示词无法阻止它读取目录、加载规则。

## 决策

多层防御,前面的层不依赖模型是否听话:

1. **隔离工作目录(主防线)**:agy 的 `cwd` 是网关专用的空目录(`%LOCALAPPDATA%\agy-relay\ws\<session>`),不传 `--add-dir`。用户仓库对 agy 不可见,代码内容只以文本形式出现在提示中(来自 Codex 的工具结果)。
2. **显式 `--mode plan`**:`-p` 未指定模式时默认是 `auto`(会自动批准工作区编辑),必须显式覆盖。绝不使用 `--dangerously-skip-permissions`。headless 下无法获得批准的动作会被软拒绝并记入 `denied_actions`。
3. **`--sandbox`**:终端沙箱限制。
4. **`--settings`**:`agentMode: "plan"` 加 deny 规则(键名待 Spike 确认)。首次实跑时带 `--settings` 的运行触发了重新登录,原因查清之前默认不启用这一层。
5. **`--disable-slash-commands`**。
6. **提示约束**:明确"你是模型端点,所有动作通过 tool_calls 交给 Codex"。
7. **事件审计**:监控 `step_update` 中 `step_type == "tool"` 的事件,默认记录告警,可配置为中止并重试。

## 备选

- 只用提示约束:不可靠,拒绝。
- ACP 后端拒绝所有 `session/request_permission`:控制力最强,但只有需要批准的工具才会触发请求,只读工具仍会执行;复杂度高。作为 ADR-001 的后续选项保留。
- 修改 agy 二进制或拦截其网络:违反项目底线(ADR-000),拒绝。

## 后果

- agy 可能仍会在隔离目录里做只读操作(例如列空目录),浪费少量时间和额度,但不会影响用户文件。
- 需要图片时,图片文件放进隔离目录供 agy 只读查看,审计白名单允许这一类读取。
- 若 Spike 发现 plan 模式下 agy 不输出 `structured_output`(例如只给计划),退回 `default` 模式 + 隔离目录 + 审计。
