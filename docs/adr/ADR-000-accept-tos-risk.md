# ADR-000 · 接受 Antigravity 条款风险,按"透明中间人"形态推进

- 状态:已接受
- 日期:2026-12-16
- 决策人:rechen(项目负责人)

## 背景

调研发现 Antigravity 附加条款第 6 条原文:

> Do not abuse, harm, interfere with, or disrupt the Service. This includes … (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; … However, running the unmodified Antigravity harness through its supported interfaces such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, … is permitted. Violations may result in suspension of your Antigravity access with an appeal path for re-enablement. This will have no impact on your broader Google account.

本项目让 agy 为 Codex 的代理循环充当模型端点,属于 (b) 所述"raw model proxy for an external agent loop"。即便只使用官方 headless 接口、不碰 token,也落在禁止范围内。2026 年 10–11 月官方论坛也曾明确答复"在 Codex 中包装 agy 不被消费级计划支持"。

## 备选方案

1. **合规子代理形态**:Codex 通过 MCP 工具调用原版 agy 完成独立子任务(条款明确允许),但 agy 保留自身工具,且 Codex 主循环仍需另一个模型。
2. **网关 + Gemini API key**:Codex 原生体验,走 AI Studio 计费/免费额度,不使用 AI Pro 订阅。
3. **透明中间人(本方案)**:目标体验最完整,但违反 6(b)。

## 决策

项目负责人在知情的前提下选择方案 3,自担风险。

## 约束(本项目的初衷)

本项目的初衷只是验证"Codex 通过 agy 使用 Gemini"这条流程能否走通,本意并不是绕过或破解 Antigravity。因此设计上遵守以下约束:

- 只调用未修改的官方 `agy` 可执行文件及其公开参数;不修改、不注入、不打补丁。
- 不读取、提取或重放 OAuth token 和任何凭据;不直接调用 Google 私有/内部 API。
- 只服务本机单用户;不共享、不汇聚、不转售额度。
- 文档与 README 显著标注风险。

## 后果

- 可能导致 Antigravity 使用权被暂停(按条款不影响整个 Google 账号,有申诉渠道)。
- 若 Google 收紧检测或改动 headless 接口,项目可能失效。架构上保持后端可替换(`AgyBackend` 接口),必要时可改接 Gemini API key 后端(方案 2)而保留其余模块。
- 建议控制使用强度,不长时间高频自动化运行。
