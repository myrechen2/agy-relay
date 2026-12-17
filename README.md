# agy-relay

让 **Codex**(命令行、桌面版、IDE 插件)用你的 Google AI Pro 订阅里的 Gemini 模型干活。

agy-relay 是一个运行在本机(Windows)的网关:Codex 以为自己在和 OpenAI 的服务器对话,其实连的是本机的 agy-relay;网关把每次请求翻译成一次官方 **Google Antigravity CLI(`agy.exe`)** 调用,再把 Gemini 的回答(包括工具调用)翻译回 OpenAI **Responses API** 格式。工具始终由 Codex 自己执行,agy 只负责"想",不负责"做"。

```
┌──────────┐  POST /v1/responses (SSE)  ┌─────────────┐  stdin/stdout NDJSON  ┌──────────┐
│ Codex CLI│ ─────────────────────────▶ │  agy-relay  │ ────────────────────▶ │ agy.exe  │──▶ Google
│ (执行工具)│ ◀───────────────────────── │  (翻译/守卫) │ ◀──────────────────── │ (官方客户端)│   (AI Pro 订阅)
└──────────┘   function_call / message  └─────────────┘   stream-json events  └──────────┘
```

**状态**:已在 Windows 本机用真实 Codex + 真实 agy 跑通日常对话、读写文件、执行命令,以及 Codex 桌面版的 Computer Use(实测让 Gemini 打开"画图"画了一幅画)。ACP 后端仍是实验功能。

## ⚠️ 先读这一段:条款风险

Antigravity 附加条款第 6 条 (b) 款明确禁止"repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend"。本项目的核心形态正是这一种。项目负责人已知悉并选择自担风险,详见 [ADR-000](docs/adr/ADR-000-accept-tos-risk.md)。已知后果是 **Antigravity 使用权可能被暂停**(条款写明不影响整个 Google 账号,并有申诉渠道)。本项目坚持的底线:只调用未修改的官方 `agy` 客户端,不提取/重放 OAuth token,不直接调用任何私有 API,不共享账号。

## 快速开始(Windows)

完整步骤和排错见 [安装与使用指南](docs/06-user-guide-windows.md)。

**1. 准备**:Node.js 22+;Codex CLI(`npm i -g @openai/codex`)或 Codex 桌面版;agy 已登录(`agy login`),`agy models` 能列出模型。

**2. 安装**

```powershell
git clone https://github.com/myrechen2/agy-relay.git
cd agy-relay
npm ci
npm run build
```

**3. 配置默认模型**:在仓库根目录新建 `agy-relay.config.json`:

```json
{
  "models": {
    "*": { "agyModel": "gemini-4-hydrogen-medium" }
  }
}
```

模型名用 `agy models` 里带等级后缀的完整 ID。

**4. 把 Codex 切到网关**:双击 `scripts\codex-agy.cmd`,菜单里选 **1**。脚本会备份 `%USERPROFILE%\.codex\config.toml`,写入网关的 provider 和 agy 的模型列表,并把密钥存进环境变量 `AGY_RELAY_KEY`。结束时可以让它开一个新窗口启动网关;也可以自己启动:

```powershell
node dist\cli.js serve -q
```

**5. 使用 Codex**:**打开一个新终端**运行 `codex`;桌面版或 IDE 插件要完全退出再打开。模型菜单里会出现 agy 的模型(Gemini 4 Hydrogen / Neon / Carbon、Claude Opus / Sonnet 5.5),照常使用即可。

**恢复原来的 Codex 配置**:再运行 `scripts\codex-agy.cmd`,选 **9**。

## 用法

### 切换脚本

`scripts\codex-agy.cmd`(macOS / Linux 用 `scripts/codex-agy.sh`)。不走菜单也可以直接带参数:

```powershell
.\scripts\codex-agy.ps1 use                                  # 切到 agy-relay(等同菜单 1)
.\scripts\codex-agy.ps1 use -Model gemini-4-hydrogen-medium   # 指定写进 Codex 配置的默认模型
.\scripts\codex-agy.ps1 restore                              # 恢复原配置(等同菜单 9)
.\scripts\codex-agy.ps1 status                               # 查看当前用的是哪套配置
```

- 只改 `model`、`model_provider` 等几行,并追加一段 `[model_providers.agyrelay]`;MCP 服务器、项目信任设置、其他 provider 都不动。
- `git pull` 更新后再选一次 **1**,会重新编译并刷新设置和模型列表。
- 细节见[指南 §5.1](docs/06-user-guide-windows.md#51-一键切换推荐)。

### 推理等级

在 Codex 里选的推理等级会变成 agy 模型名的后缀:选 Gemini 4 Hydrogen + 低,网关就运行 `gemini-4-hydrogen-low`。Codex 的菜单只显示该模型在 agy 里有的档位(例如 Carbon 和 Claude 没有 xhigh)。

### Computer Use / Browser Use

在 Codex 桌面版里选一个 agy 模型,输入框里打 `@computer` 选 **Computer**,再描述任务,例如"打开画图,画一个太阳"。Codex 负责截屏和点击,Gemini 看截图决定下一步;agy 自己从不操作电脑。每一步都是一次完整的 agy 调用,所以比 GPT 模型慢不少。详见[指南 §6.1.1](docs/06-user-guide-windows.md#611-computer-use--browser-use)。

### 图片

Codex 的截图和你贴进对话的图片会存成文件交给 agy 查看,只保留最近 3 张,请求结束后删除。

### 网关命令行

```powershell
node dist\cli.js serve                  # 启动网关(默认 http://127.0.0.1:8787/v1)
node dist\cli.js serve -q               # 只打印警告和错误
node dist\cli.js serve --record         # 把每个请求录制到 .\recordings,排查问题用
node dist\cli.js serve --backend acp    # 实验:常驻一个 agy acp 进程,省掉每次启动
node dist\cli.js codex-config           # 打印手动配置 Codex 用的配置块和密钥
node dist\cli.js config                 # 打印最终生效的配置
node dist\cli.js help                   # 全部命令和选项
```

在仓库目录执行 `npm link` 后,可以把 `node dist\cli.js` 换成 `agy-relay`。常用选项:

| 选项 | 作用 |
|---|---|
| `-q`, `--quiet` | 只打印警告和错误(等同 `--log-level warn`),启动成功时打印一行监听地址 |
| `--log-level <lvl>` | `debug` / `info`(默认)/ `warn` / `error` |
| `--log-prompts` | 把提示原文写进日志(默认只记长度和哈希),仅排查时打开 |
| `--record`, `--record-dir <dir>` | 录制请求、提示、agy 事件流和返回给 Codex 的内容。录制含你的代码,请勿外传 |
| `--backend acp` | 实验性 ACP 后端,尚未在真实 agy 上验证。出问题时去掉即可 |
| `--port <port>` | 换端口。用切换脚本的话,改 `agy-relay.config.json` 的 `listen.port` 再选一次 1 |
| `--config <file>` | 指定配置文件 |

### 检查网关

```powershell
curl.exe http://127.0.0.1:8787/healthz
curl.exe -H "Authorization: Bearer $env:AGY_RELAY_KEY" http://127.0.0.1:8787/relay/usage   # 查看 AI Pro 剩余额度
```

## 工作原理

1. 你在 Codex 里发一句话。Codex 把整段上下文发给网关:系统提示、历史消息、之前工具执行的结果、可用工具清单(shell、apply_patch、截屏点击等),以及你选的模型和推理等级。
2. 网关把这些内容拼成一份纯文本提示,写明有哪些工具,并要求模型只能用规定的 JSON 格式回答:要么是给你的文字,要么是"调用某个工具,参数是什么"。图片先存成文件让 agy 读取。
3. 网关在一个隔离的临时目录里启动 agy(plan 模式,不给它自己的工具),agy 把提示发给 Gemini,拿回回答。
4. 网关检查回答。格式不对,或调用了清单里没有的工具,就把具体错误告诉模型让它重写,最多重试几次。合格的回答翻译成 Responses API 的流式事件发回给 Codex。
5. Codex 显示文字,或在你的电脑上执行工具调用(需要审批时会先问你),结果作为下一轮请求再发给网关,直到模型给出最终回答。

**为什么 agy 只当"脑子"**:如果让 agy 自己改文件、跑命令,Codex 看不到这些动作,审批和沙盒都管不到,等于两个 agent 抢同一台电脑。所以网关把 agy 关在空目录里,拦掉危险参数,它要权限一律拒绝(见 [ADR-003](docs/adr/ADR-003-agy-isolation.md))。

**两种后端**:默认每个请求新起一个 agy 进程,跑完就退出,简单稳定但每次有启动开销;实验性的 ACP 后端常驻一个 `agy acp` 进程,每个请求开一个会话。

## 局限

- **慢**:一轮 agy 调用通常十几秒,Codex 一个任务要来回十几到几十轮;Computer Use 每一步都要截图交给 Gemini,更慢。
- **额度**:每一轮都消耗 AI Pro 额度,并带着 agy 自身的系统提示开销。
- **格式出错**:Gemini 偶尔会把工具调用写错,靠网关报错重试兜底;重试仍失败时降级为纯文本回复。
- **默认同一时间只跑一个 agy**:同时开多个 Codex 会话时请求会排队。
- **不支持 Code Mode**(`tool_mode: code_mode_only`),Computer Use 不依赖它。

## 开发

```powershell
npm ci
npm run check    # 类型检查 + lint + 格式检查 + 测试
npm run build
```

测试使用 `test/kit/` 里的假 agy(fake-agy),不需要真实 agy 和网络。CI 在 Ubuntu 和 Windows 上运行。贡献约定见 [CLAUDE.md](CLAUDE.md)。

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/06-user-guide-windows.md](docs/06-user-guide-windows.md) | 安装与使用指南(Windows)、排错手册 |
| [docs/01-PRD.md](docs/01-PRD.md) | 需求文档:目标、非目标、用户场景、成功标准 |
| [docs/02-technical-design.md](docs/02-technical-design.md) | 技术设计:架构、模块边界、接口、数据流、时序 |
| [docs/03-test-and-validation-plan.md](docs/03-test-and-validation-plan.md) | 测试与验证计划 |
| [docs/04-milestones-and-tasks.md](docs/04-milestones-and-tasks.md) | 里程碑、模块任务清单与进度 |
| [docs/05-research-notes.md](docs/05-research-notes.md) | 调研记录与来源(Codex 实测、agy 接口、条款) |
| [docs/adr/](docs/adr/) | 架构决策记录(ADR-000 ~ ADR-004) |
| [docs/fixtures/codex-0.178/](docs/fixtures/codex-0.178/) | Codex CLI 0.178.0 真实请求样本(录制所得) |
