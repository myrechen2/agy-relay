# 04 · 里程碑与任务拆分

| 项 | 值 |
|---|---|
| 版本 | v0.1 |
| 日期 | 2026-12-16 |

## 1. 里程碑

| 里程碑 | 目标 | 退出标准 | 依赖用户 |
|---|---|---|---|
| **M0 设计与 Spike** | 文档定稿,拿到 agy 真实行为数据 | 本套文档合入;`agy_probe.mjs` 结果回收并据此修订 ADR-001/003 | ✅ 跑探测脚本 |
| **M1 骨架与离线闭环** | 网关能对接 Codex,用 fake-agy 跑通文本与工具调用 | 集成测试 I1–I3、I10、I12 通过;真实 Codex + fake-agy 回归通过 | — |
| **M2 真实 agy MVP** | 一次性后端 + 契约 + 守卫 + 保活 | 用户本机 E1、E2 各成功 3 次;守卫告警 0 | ✅ 本机试用 |
| **M3 健壮性** | 重试降级、断连清理、额度错误、并发、录制回放、Windows 打磨 | I4–I11 全部通过;AC4、AC5 达标 | ✅ 本机试用 |
| **M4 效果评估** | 跑完 E1–E6,产出《效果评估报告》 | 报告包含成功率、延迟、请求数、token、与直接用 agy 的对比 | ✅ 配合评估 |
| **M5 可选优化** | 视 M4 数据决定:常驻进程/增量上下文、ACP 后端、图片、流式 message | 每项单独立项,各有前后对比数据 | — |

## 2. 模块任务清单

工作量:S ≈ 半天,M ≈ 1–2 天,L ≈ 3 天以上(按一个 worker 估)。

| 任务 | 模块 | 内容 | 工作量 | 前置 | 里程碑 |
|---|---|---|---|---|---|
| T0 | — | 仓库脚手架:TS 配置、Vitest、ESLint/Prettier、CI(Linux + Windows runner)、目录结构 | S | — | M1 |
| T1 | M1 types | 按设计文档 §4 落地共享类型 | S | T0 | M1 |
| T2 | M12 testkit | fake-agy(场景回放、参数/stdin 记录、`.cmd` 包装);导入 Codex fixtures | M | T1 | M1 |
| T3 | M2 codec | Responses → Canonical;Decision → SSE;fixture 驱动的单元测试 | M | T1 | M1 |
| T4 | M3 prompt | 转录稿渲染、工具白名单、契约 schema 生成与缓存 | M | T1 | M1 |
| T5 | M4 contract | 解析、ajv 校验、错误分类、repairNote | M | T1 | M1 |
| T6 | M5 backend | `OneShotBackend`:spawn、stdin、NDJSON、超时/abort、Windows 杀进程树、`listModels`、`usage` | M | T1, T2 | M1 |
| T7 | M6 guard | 隔离目录、settings 生成、参数组装、事件审计 | S | T1 | M1 |
| T8 | M11 ops | 配置加载、日志脱敏、CLI 入口(`agy-relay serve`,首次运行打印 Codex 配置片段) | S | T1 | M1 |
| T9 | M9 core | 流水线编排、保活、重试循环、并发信号量 | M | T3–T7 | M1 |
| T10 | M10 http | Hono 服务、鉴权、SSE 写出、断连 abort、`/v1/models`、`/relay/usage` | S | T9, T8 | M1 |
| T11 | testkit | 集成测试 I1–I12;真实 Codex + fake-agy 回归脚本 | M | T10 | M1/M3 |
| T12 | 全体 | 根据 Spike 结果修正 backend/guard/contract 的细节(模式、settings 键、错误文案) | S–M | M0, T6, T7 | M2 |
| T13 | 文档 | 用户安装与使用指南(Windows),排错手册 | S | T10 | M2 |
| T14 | M11 ops | 录制/回放模式:保存请求、渲染后的提示、agy 事件流 | S | T9 | M3 |
| T15 | M8 media | 图片落盘到隔离目录,提示里写相对路径(S0 已验证 plan 模式能 `read_file` 读图) | M | T7 | M3 |
| T16 | M7 session | 增量上下文 + `SessionPoolBackend` | L | M4 数据 | M5 |
| T17 | M5 backend | `AcpBackend`(S0:冷启动省 3.5 秒/步,原生图片,权限拒绝,取消,系统提示追加) | L | T6 | M3 |
| T18 | 评估 | E2E 脚本、数据收集、《效果评估报告》 | M | M3 | M4 |

## 3. 依赖关系

```mermaid
flowchart TD
  T0 --> T1
  T1 --> T2 & T3 & T4 & T5 & T7 & T8
  T1 --> T6
  T2 --> T6
  T3 & T4 & T5 & T6 & T7 --> T9
  T8 & T9 --> T10
  T10 --> T11 & T13
  S0[[Spike S0<br/>用户本机]] --> T12
  T6 & T7 --> T12
  T9 --> T14
  T7 --> T15
  T6 --> T17
  T11 --> T18
  T18 --> T16
```

## 4. 并行分工建议(M1)

T0、T1 由主线(项目经理线程)先完成,约半天。之后可并行开 4 条工作线:

| 工作线 | 任务 | 说明 |
|---|---|---|
| W1 | T2 → T6 | 子进程与 fake-agy,需要关注 Windows 行为 |
| W2 | T3 | 纯函数,fixture 齐全,最适合独立完成 |
| W3 | T4 → T5 | 提示与契约,两者共享 schema 定义 |
| W4 | T7 → T8 | 守卫与运维,工作量小,完成后支援 T9 |

T9、T10、T11 由主线整合。每条工作线以 PR 交付,PR 必须附单元测试且不得修改 `src/types` 以外其他模块的公开接口;需要改接口时先改设计文档 §4。

## 5. 当前状态与下一步

- ✅ 文档初稿完成,Codex 侧行为已实测(见测试计划 §1)。
- ✅ T0–T11 完成:网关可以跑起来;集成测试 I1–I12 用 fake-agy 通过;真实 Codex CLI 0.178 + 网关 + fake-agy 的回归脚本 `npm run e2e:codex` 通过(工具调用往返)。
- ✅ T12 部分完成:按 [S0 第 1 次实跑](spike/S0-run1-2026-12-16.md) 去掉 `--disable-slash-commands`、默认不传 `--settings`、总是传 `--model`(配置 `models["*"]`)、登录提示出现即杀进程、解析 `AGY_ERROR`。
- ✅ T13 [安装与使用指南](06-user-guide-windows.md);T14 录制模式(`--record`)与回放工具(`test/kit/replay.ts`)。
- ✅ T12 完成(S0 第 2 次实跑):提示硬上限 180,000 字节(先截短旧工具结果,再省略最旧对话项);守卫认运行时工具名 `read_file`/`write_file`,plan 模式写入 `~/.gemini/antigravity-cli/brain/…/*.md` 视为正常,agy 自己拒绝的命令只告警;命令被拒后空回答会带"请改用 tool_calls"的说明重试;默认模型改为带强度后缀的完整 ID(`gemini-4-hydrogen-medium`),Codex 片段加自动压缩阈值。
- ✅ T15 图片:落盘到隔离目录、按路径引用,只保留最近 3 张;`view_image` 往返有集成测试。
- ✅ T17 ACP 后端(实验):`"agy": { "backend": "acp" }` 启用,一个常驻 `agy acp` 进程、每个请求一个会话,权限请求一律拒绝,取消走 `session/cancel`(设计 §6.12)。模型/模式选择、工具调用与权限请求的真实格式待在 Windows 上用真实 agy 验证。
- ✅ Windows 本机实测(2026-12-17):真实 Codex + 真实 agy 跑通日常使用;Codex 桌面版 Computer Use 能让 Gemini 操作"画图"作画。
- ⏳ 下一步:用真实 agy 试用两种后端(M2/E1、E2),对比 ACP 与一次性模式的延迟,再定 M4 评估。
