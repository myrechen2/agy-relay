# ADR-001 · agy 后端传输方式:MVP 采用"一次性 headless + stdin stream-json"

- 状态:已接受(2026-12-16,依据 S0 第 2 次实跑修订)
- 日期:2026-12-16

## 背景

agy 提供三种可编程入口:

| 方式 | 形态 | 优点 | 缺点 |
|---|---|---|---|
| A. 一次性 headless | 每个请求启动一次进程 | 无状态、隔离彻底、每次可换模型/强度/schema、超时即杀 | 冷启动开销;每次都是新对话(需全量回放) |
| B. 常驻 stream-json | `--input-format stream-json --output-format stream-json`,stdin 每行一轮 | 省冷启动;天然保留对话上下文 | 一个进程一个会话;轮中写入的消息只会排队不会打断;无取消(只能杀进程);模型/schema 在进程级固定;`control_request` 会直接让进程以 2 退出 |
| C. ACP(`agy acp`) | JSON-RPC over stdio | 官方支持的集成接口;客户端处理 `session/request_permission`(可全部拒绝);有 `session/cancel`;可能支持图片块;一个进程多会话 | 实现复杂度最高;官方定位是"完整代理编辑器集成",会话里会默认带上 agy 的工具和上下文;行为细节需逆向观察 |

在方式 A 内部,提示有两种送法:命令行参数 `-p "<提示>"`,或 `--input-format stream-json` 下通过 stdin 发一行 `{"event":"user","message":{"content":"…"}}` 后关闭 stdin。

## 决策

MVP 采用 **A + stdin 送提示**:

```
agy.exe --input-format stream-json --output-format stream-json \
        --mode plan --sandbox \
        --json-schema <file> --model X [--effort Y]
stdin:  {"event":"user","message":{"content":"<渲染后的提示>"}}\n  然后关闭
```

注意:stream-json 输入模式本身就是 print 模式,**不要再传 `-p`**(官方文档:此模式下传 `-p` 的提示会被丢弃;第三方项目 agentic-hive 曾因 `agy -p` 缺少提示参数而失败,改为不带 `-p` 后正常)。stdin 写完一行 UTF-8(无 BOM)后必须关闭,否则可能挂住。

理由:

1. stdin 送提示避开 Windows 命令行 32K 长度限制和引号转义问题(Codex 首轮请求就有约 22 KB 系统文本)。
2. 无状态与 Codex 的 `store=false` 全量历史天然匹配(ADR-004)。
3. 每次请求都是全新进程,守卫(隔离目录、模式)最容易保证;出问题杀掉即可。
4. 实现最简单,能最快验证"效果"这个核心问题。

B 与 C 作为同一 `AgyBackend` 接口的后续实现:

- 若 Spike 显示冷启动 > 3 秒,或全量回放导致额度消耗不可接受 → 实现 B(`SessionPoolBackend`,按 sessionKey 复用进程,配合 ADR-004 的增量策略)。
- 若 plan 模式拦不住工具、或需要图片 → 评估 C(`AcpBackend`,对所有权限请求返回拒绝,不声明 fs/terminal 客户端能力)。

## 后果

- 每步延迟包含 agy 冷启动和 agy 自身的代理开销。第三方实测一个极简提示整轮约 **18 秒**;Codex 一个任务通常有十几到几十步,这会是体验的最大短板,需在 Spike 中量化冷启动与模型耗时各占多少。若冷启动占大头,优先做方案 B。
- 上下文与额度开销随轮数线性增长。

## 修订记录

- 2026-12-16:[S0 第 1 次实跑](../spike/S0-run1-2026-12-16.md)没有拿到成功回答,冷启动数据无效(90 秒 init 疑似网络问题导致模型目录拉取超时)。命令行去掉 `--disable-slash-commands`(会让 plan 失效)和 `--settings`,`--model` 改为必填。另外确认了两条后端必须处理的输出:登录失效时 stderr 的 `Authentication required`(需立即杀进程),以及 `AGY_ERROR: {json}`(退出码 3,带 `retryable`)。传输方式的决定仍待第 2 次实跑。
- 2026-12-16(第 2 次实跑,[记录](../spike/S0-run2-2026-12-16.md)):冷启动实测约 **3.5 秒**,一次性模式整轮 10–15 秒;常驻进程后续轮次 4–7 秒;ACP 一轮 4.6 秒,并且支持图片块、`session/request_permission`、`session/cancel`、`_meta.antigravity.systemPrompt.append`、按轮的 usage。**决定**:MVP 保持一次性后端(已实现,可用);**ACP 后端(T17)提前到 M3**,作为首选优化;常驻 stream-json 方案(B)不再单独实现,因为 ACP 同样省掉启动开销,而且多出图片、权限和取消能力。stdin 提示的硬上限约 190,000 字节(超出会被 agy 截断),网关侧限制为 180,000 字节。
