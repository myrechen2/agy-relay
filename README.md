# agy-relay

> 状态:**M1 完成,M3 功能已合入**:网关可运行,已用真实 Codex CLI + 假 agy(fake-agy)跑通工具调用往返;Spike S0 两次实跑的结论已落实到代码(T12);图片按文件传给 agy(T15);录制/回放(T14);实验性 ACP 后端(T17)。真实 agy 上的效果待试用(M2)。安装使用见 [docs/06-user-guide-windows.md](docs/06-user-guide-windows.md);Codex 配置可以用 `scripts\codex-agy.cmd` 一键切到网关或恢复原样(指南 §5.1)。

agy-relay 是一个运行在本机(Windows)的"透明中间人"网关:让开源的 **Codex CLI** 把一个本地地址当作 OpenAI 兼容的模型提供方,网关再把每一次模型请求转交给官方 **Google Antigravity CLI(`agy.exe`)**,拿到 Gemini 的回答后翻译回 OpenAI **Responses API** 格式(包括工具调用)。工具始终由 Codex 自己执行,agy 只负责"想",不负责"做"。

```
┌──────────┐  POST /v1/responses (SSE)  ┌─────────────┐  stdin/stdout NDJSON  ┌──────────┐
│ Codex CLI│ ─────────────────────────▶ │  agy-relay  │ ────────────────────▶ │ agy.exe  │──▶ Google
│ (执行工具)│ ◀───────────────────────── │  (翻译/守卫) │ ◀──────────────────── │ (官方客户端)│   (AI Pro 订阅)
└──────────┘   function_call / message  └─────────────┘   stream-json events  └──────────┘
```

## ⚠️ 先读这一段:条款风险

Antigravity 附加条款第 6 条 (b) 款明确禁止"repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend"。本项目的核心形态正是这一种。项目负责人已知悉并选择自担风险,详见 [ADR-000](docs/adr/ADR-000-accept-tos-risk.md)。已知后果是 **Antigravity 使用权可能被暂停**(条款写明不影响整个 Google 账号,并有申诉渠道)。本项目坚持的底线:只调用未修改的官方 `agy` 客户端,不提取/重放 OAuth token,不直接调用任何私有 API,不共享账号。

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/01-PRD.md](docs/01-PRD.md) | 需求文档:目标、非目标、用户场景、成功标准 |
| [docs/02-technical-design.md](docs/02-technical-design.md) | 技术设计:架构、模块边界、接口、数据流、时序 |
| [docs/03-test-and-validation-plan.md](docs/03-test-and-validation-plan.md) | 测试与验证计划,含必须先在你本机跑的 agy Spike |
| [docs/04-milestones-and-tasks.md](docs/04-milestones-and-tasks.md) | 里程碑、模块任务清单与依赖 |
| [docs/05-research-notes.md](docs/05-research-notes.md) | 调研记录与来源(Codex 实测、agy 接口、条款) |
| [docs/06-user-guide-windows.md](docs/06-user-guide-windows.md) | 安装与使用指南(Windows)、排错手册 |
| [docs/adr/](docs/adr/) | 架构决策记录(ADR-000 ~ ADR-004) |
| [docs/fixtures/codex-0.178/](docs/fixtures/codex-0.178/) | Codex CLI 0.178.0 真实请求样本(录制所得) |
| [spike/codex_recorder.py](spike/codex_recorder.py) | 录制 Codex 请求用的极简假服务端 |

## 关键结论速览

1. **Codex 只支持 Responses API**:`wire_api = "chat"` 已在 2026 年移除。网关必须实现 `POST /v1/responses` 的流式 SSE 子集。我们已用 Codex 0.178.0 实测跑通一次"工具调用 → Codex 执行 → 带结果再次请求"的往返。
2. **后端传输**:MVP 用"每个请求一次性启动 `agy --input-format stream-json --output-format stream-json`,通过 stdin 送一条消息",全量回放历史;常驻进程和 ACP 作为后续优化(见 ADR-001)。
3. **双代理冲突**:不能只靠提示词。agy 运行在一个空的隔离工作目录里(看不到你的仓库),叠加 `--mode plan`、不给自动批准、`--sandbox`、提示词约束和事件流监控(见 ADR-003)。
4. **图片**:stream-json 输入只接受文本块。网关把图片落盘到隔离目录,让 agy 在 plan 模式下用 `read_file` 打开(S0 已验证,T15)。
5. **延迟与配额是最大短板**:第三方实测 agy 跑一个极简提示整轮约 18 秒,而 Codex 一个任务会发十几到几十次模型请求,每次都消耗 AI Pro 额度并带着 agy 自身的系统提示开销。

## 下一步

1. 按[使用指南](docs/06-user-guide-windows.md)接上真实 agy 试用(M2),跑 E1、E2。
2. 试用实验性 ACP 后端(指南 §6.2,配合 `--record`),确认模型选择、权限请求和取消在真实 agy 上的表现,对比两种后端的延迟。进度见[里程碑](docs/04-milestones-and-tasks.md)。
