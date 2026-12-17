# 06 · 安装与使用指南(Windows)

| 项 | 值 |
|---|---|
| 版本 | v0.2(已在 Windows 本机用真实 Codex + 真实 agy 验证) |
| 日期 | 2026-12-17 |
| 适用 | Windows 10/11,PowerShell;Linux/macOS 命令类似 |

> 使用前请先读 README 的"条款风险"一节和 [ADR-000](adr/ADR-000-accept-tos-risk.md)。

## 1. 准备

| 需要 | 怎么确认 |
|---|---|
| Node.js 22 或更新 | `node -v` |
| Codex CLI | `npm i -g @openai/codex`,然后 `codex --version`(本项目按 0.178.0 验证) |
| agy(Antigravity CLI)且已登录 | `agy login --status` 后 `$LASTEXITCODE` 为 `0`。不是 0 就先运行 `agy login` |
| agy 能列出模型 | `agy models`,记下一个模型名,下面叫 `<agy 模型名>` |

如果 `agy models` 很慢或超时,多半是 agy 访问 Google 的网络不通。agy 会读取 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`,没设置时用 Windows 系统代理。先把这一步弄顺,否则每个请求都会很慢(S0 第 1 次实跑的 90 秒启动就是这个现象)。

## 2. 安装 agy-relay

```powershell
git clone https://github.com/myrechen2/agy-relay.git
cd agy-relay
npm ci
npm run build
```

之后用 `node dist\cli.js <命令>` 运行。想要全局命令 `agy-relay`,可以在仓库目录执行 `npm link`。

## 3. 配置

在你打算启动网关的目录(例如仓库根目录)新建 `agy-relay.config.json`。最小配置只需要一个默认模型:

```json
{
  "models": {
    "*": { "agyModel": "gemini-4-hydrogen-medium" }
  }
}
```

- `"*"` 表示 Codex 发来的任何模型名都映射到这个 agy 模型。plan 模式下 agy 必须拿到 `--model`,否则直接报错退出。
- 模型名要用 `agy models` 里**带强度后缀的完整 ID**(如 `-low`/`-medium`/`-high`)。`gemini-4-hydrogen-medium` 在 S0 实测中较快。
- 也可以给不同名字配不同模型或推理强度:`"gemini-pro": { "agyModel": "...", "effort": "high" }`。Codex 请求里的 `reasoning.effort` 优先。
- 其余选项和默认值见[技术设计 §7](02-technical-design.md#7-配置m11)。`node dist\cli.js config` 打印最终生效的配置。
- 配置文件也可以放在 `%LOCALAPPDATA%\agy-relay\config.json`,或用 `--config <文件>` 指定。

## 4. 第一次启动

```powershell
node dist\cli.js serve
```

第一次运行会生成本地密钥(保存在 `%LOCALAPPDATA%\agy-relay\relay-key`),并打印一段 Codex 配置。随时可以用 `node dist\cli.js codex-config` 再打印一次。

启动后日志里应该看到:

- `agy-relay listening`,地址默认 `http://127.0.0.1:8787/v1`
- `agy is signed in`。如果是 `agy is not signed in`,先去另一个终端运行 `agy login`

## 5. 配置 Codex

### 5.1 一键切换(推荐)

仓库自带切换脚本,效果类似 DeepSeek 的 Codex 配置脚本:双击 `scripts\codex-agy.cmd`,或在 PowerShell 里运行

```powershell
powershell -ExecutionPolicy Bypass -File scripts\codex-agy.ps1
```

菜单里选 **1** 切到 agy-relay,选 **9** 恢复原来的 Codex 配置。选 1 后脚本要调用 `agy models` 获取模型列表,需要等一会儿(最多约 45 秒),看到 `Codex now uses agy-relay: ...` 再进行后面的步骤。也可以不走菜单:

```powershell
.\scripts\codex-agy.ps1 use                                  # 切到 agy-relay
.\scripts\codex-agy.ps1 use -Model gemini-4-hydrogen-medium   # 指定写进 Codex 配置的模型名
.\scripts\codex-agy.ps1 restore                              # 恢复
.\scripts\codex-agy.ps1 status                               # 查看当前用的是哪套配置
```

脚本做的事(背后是 `node dist\cli.js codex-use` / `codex-restore`,装了全局命令也可以直接 `agy-relay codex-use`):

- **备份**:第一次切换时把 `%USERPROFILE%\.codex\config.toml` 原样存到 `%USERPROFILE%\.codex\backup-agy-relay\original-config.toml`,并记下被替换的 `model`、`model_provider` 等几行。每次写入前的版本另存为 `last-config.toml`。
- **切换**:把 `model`、`model_provider`、`model_context_window`、`model_auto_compact_token_limit` 换成网关的值,在文件末尾写入 `[model_providers.agyrelay]`,两段都用 `# >>> agy-relay` / `# <<< agy-relay` 注释包住。MCP 服务器、项目信任设置、其他 provider 和注释都保持不动。端口和模型名取自仓库根目录的 `agy-relay.config.json`(和在那里运行 `serve` 时用的是同一份)。
- **模型列表**:写入 `%USERPROFILE%\.codex\agy-relay-models.json` 并在 `config.toml` 里用 `model_catalog_json` 指向它。Codex(命令行、桌面版、IDE 插件)的模型菜单里就只显示 agy 的模型(Gemini 4 Hydrogen / Neon / Carbon、Claude Opus / Sonnet 5.5),推理等级也只显示该模型在 agy 里有的档位(例如 Carbon 和 Claude 没有 xhigh)。列表来自 `agy models`;agy 没响应时用内置的 agy 1.5.32 列表,输出里会注明。恢复时这个文件会被删掉,原来的 `model_catalog_json`(比如 DeepSeek 脚本写的)会放回去。
- **密钥**:把网关密钥写进用户环境变量 `AGY_RELAY_KEY`(相当于 `setx`),当前 PowerShell 窗口也会设上。
- **恢复**:删掉网关写入的内容,把原来的 `model`、`model_provider` 等放回原处。切换期间 Codex 新加的内容(例如新信任的项目)会保留。想要一字不差地回到切换前,可以手动把 `original-config.toml` 复制回去。
- `dist` 没编译或比源码旧时,脚本会先运行 `npm run build`(需要已经 `npm ci`)。
- 已经切换过的话,`git pull` 后再选一次 **1** 就会刷新设置和模型列表,备份仍是第一次切换前的那份。

**推理等级怎么生效**:agy 的模型名自带等级后缀(`gemini-4-hydrogen-low` … `-xhigh`)。在 Codex 里选 Gemini 4 Hydrogen + 低,网关就运行 `gemini-4-hydrogen-low`,不会再把 `--effort` 和带后缀的模型名一起传给 agy(以前会报 `conflicts with --effort=low`)。

切换之后:先在一个终端里启动网关(菜单 1 结束时可以让脚本开一个新窗口来跑 `serve`),再 **打开一个新终端** 运行 `codex`。Codex 桌面版或 IDE 插件开着的话,需要完全退出再打开。

如果 `config.toml` 里设置了默认 `profile = "..."`,脚本会提示:profile 可能覆盖 `model` 和 `model_provider`,导致 Codex 没走网关。

macOS / Linux 用 `scripts/codex-agy.sh`,参数相同(`use`、`restore`、`status`)。

### 5.2 手动配置

1. 把打印出来的配置块追加到 **用户级** `%USERPROFILE%\.codex\config.toml`。项目里的 `.codex\config.toml` 会忽略 provider 配置,放那里不生效。
2. 按提示设置密钥环境变量,然后 **打开一个新终端** 让它生效:

   ```powershell
   setx AGY_RELAY_KEY "<打印出来的密钥>"
   ```

3. 在新终端里进入你的项目,正常使用 Codex:

   ```powershell
   cd C:\path\to\your\project
   codex
   ```

Codex 启动时提示 `Model metadata for ... not found` 是正常的:Codex 不认识这个模型名,会用默认元数据。配置里的 `model_context_window` 就是为此准备的。

## 6. 检查网关是否正常

```powershell
# 无需密钥
curl.exe http://127.0.0.1:8787/healthz

# 需要密钥
curl.exe -H "Authorization: Bearer $env:AGY_RELAY_KEY" http://127.0.0.1:8787/v1/models
curl.exe -H "Authorization: Bearer $env:AGY_RELAY_KEY" http://127.0.0.1:8787/relay/usage
```

`/relay/usage` 返回 `agy usage` 的原始输出,用来查看 AI Pro 剩余额度。

## 6.1 图片

Codex 的 `view_image` 截图和你贴进对话的图片会被网关保存到本次请求的隔离目录(`ws\<会话>\img\`),agy 在 plan 模式下打开文件查看。只传最近 3 张,更早的换成文字说明;请求结束后连同隔离目录一起删除。

切换脚本写的模型目录已经给 agy 模型打开了图片输入(`input_modalities` 含 `image`),所以 Codex 会保留截图和贴图,并提供 `view_image` 工具。

## 6.1.1 Computer Use / Browser Use

Codex 桌面版的 Computer Use 和 Browser Use 是自带插件,它们通过一个叫 `node_repl` 的 MCP 服务器截屏、点击、打字。用法和 GPT 模型一样:在 Codex 桌面版里选一个 agy 模型,输入框里打 `@computer` 选 **Computer**,再描述任务。

每一步的流程:Codex 把 `node_repl` 的工具交给模型 → 网关把它放进 agy 的提示(工具名写作 `mcp__node_repl.js`)→ Gemini 回一个调用 → 网关以 Codex 认的格式(`namespace` + `name`)交回 → Codex 在你的电脑上执行并截屏 → 截图作为工具结果回来,网关存成文件给 agy 看。agy 自己从不操作电脑(ADR-003),所以 agy 自带的 Cua Driver、社区的 computer-use 扩展这些"让 agy 自己动手"的方式都不用。

注意:

- **慢**:每一步是一次完整的 agy 调用(十几到几十秒),一个任务往往要几十步。
- **不开 Code Mode**:DeepSeek 的脚本给 deepseek-flash 开了 Code Mode(`tool_mode: code_mode_only`),这时 Codex 只给模型一个自由文本的 `exec` 工具,网关执行不了,所以 agy 的目录不开。Computer Use 不依赖它。
- 默认放行的 MCP 服务器只有 `node_repl` 和 `cua_repl`(Computer Use / Browser Use 用的)。想让 agy 模型用你自己配置的其他 MCP 服务器,在 `agy-relay.config.json` 的 `tools.allow` 里加 `"mcp__<服务器名>.*"`(要把默认的几项一起写上)。
- 已在 Windows 本机实测:Codex 桌面版对 agy 模型显示 `@computer`,Gemini 能看懂截图并操作"画图"画出图画。

## 6.2 ACP 后端(实验)

默认每个请求启动一次 agy。加上下面的配置后,网关改为常驻一个 `agy acp` 进程,每个请求开一个 ACP 会话,省掉每次的启动时间:

```json
{
  "agy": { "backend": "acp" },
  "models": { "*": { "agyModel": "gemini-4-hydrogen-medium" } }
}
```

- 也可以不改配置,启动时加 `--backend acp`:`node dist\cli.js serve --backend acp --record`。
- 还在实验阶段:选模型、plan 模式、工具权限请求的处理方式都是按 ACP 规范写的,尚未在真实 agy 上验证。建议同时加 `--record`,有问题时把录制目录发给维护者。
- agy 向网关请求的任何权限(运行命令、改文件)都会被拒绝;只有读本次请求隔离目录里的文件(网关保存的图片)会放行。
- `agy.extraArgs` 对 ACP 后端无效。空闲 10 分钟后 agy 进程自动退出,下次请求再启动。
- 出问题时删掉 `"backend"` 这一行即回到默认的一次性模式。

## 7. 日志、录制与隐私

- 日志是每行一个 JSON,打印到网关终端的 stderr。默认不记录提示原文,只记长度和哈希;`authorization` 头和密钥永远不出现在日志里。
- 默认(`info`)每个请求会打印 `request received` 和 `response completed` 两行。嫌多就加 `--quiet`(简写 `-q`,等同于 `--log-level warn`):只打印警告和错误(例如 agy 未登录、agy 输出被拒、请求失败),启动成功时另外打印一行 `agy-relay listening on http://...`。只想看错误用 `--log-level error`。同时写了 `--log-level` 时以它为准。
  ```powershell
  node dist\cli.js serve -q
  ```
- `--log-level debug` 能看到每次 agy 运行的模型、提示大小和 agy 的 stderr。
- `--log-prompts` 会把提示原文写进日志,仅在排查问题时打开。
- **录制模式**:`--record` 或 `--record-dir <目录>`(默认 `.\recordings`)。每个请求一个目录,包含 Codex 请求、渲染后的提示、agy 事件流、发给 Codex 的 SSE 和最终结果。录制内容包含你的代码和命令输出,请勿外传。录制可以离线回放,用来在改代码后做回归(见 `test/kit/replay.ts`)。

## 8. 排错

| 现象 | 原因与处理 |
|---|---|
| Codex 报 401 / unauthorized | Codex 没读到密钥,或密钥不一致。确认在**新终端**里 `echo $env:AGY_RELAY_KEY` 与 `node dist\cli.js codex-config` 打印的一致 |
| Codex 报错信息含 `agy login` | agy 登录失效。网关检测到 agy 要求浏览器登录时会立刻停止它,不会再弹浏览器等 60 秒。在终端运行 `agy login`,再重试 |
| 报错含 `plan model not specified` | 没配模型。按第 3 节加 `"*": { "agyModel": "..." }` |
| 报错含 `quota`、`rate limit`,Codex 显示额度类提示 | AI Pro 额度用完或被限流。`/relay/usage` 查看,等额度恢复 |
| `agy-relay is busy` | 默认同一时间只跑一个 agy,第二个请求排队超过 `queueTimeoutMs`(默认 120 秒)。通常是开了多个 Codex 会话,或子代理同时请求 |
| Codex 显示 stream disconnected 并自动重试 | agy 失败或超时(默认 10 分钟)。看网关日志里 `response failed` 一行的 `code` 和 `error` |
| 每一步都很慢 | 每个请求都要冷启动一次 agy(约 3.5 秒),一步通常 10–15 秒(S0 第 2 次实跑)。明显更慢时先查第 1 节的网络问题。后续的 ACP 后端会省掉启动时间 |
| 日志出现 `guard: agy used its own tools` | agy 想用它自己的工具。它运行在空的隔离目录里,碰不到你的项目,默认只记录。想直接中止并重试,配置 `"guard": { "onToolUse": "abort" }` |
| 启动报 `workspace root ... is inside the git repository` | 隔离目录落在了某个 git 仓库里,agy 会看到仓库内容。把 `workspaceRoot` 设到任何仓库之外(默认 `%LOCALAPPDATA%\agy-relay\ws`) |
| 端口被占用(`EADDRINUSE`) | `--port 8788` 换端口,同时改 Codex 配置里的 `base_url`(用 5.1 的脚本的话,把端口写进 `agy-relay.config.json` 的 `listen.port`,再选一次 1) |
| 日志里有 `jetski: no output produced … auto-denied` | 正常。agy 自己想跑命令,被 headless 模式自动拒绝;网关会提醒它改用 tool_calls 让 Codex 执行 |
| 日志里有 `conversation cut to fit agy input limit` | 对话超过 agy 的输入上限(约 190 KB),网关截短了旧的工具结果或省略了最早的内容。Codex 一般会先自动压缩;频繁出现可在 Codex 里用 `/compact` 或开新会话 |
| 报错含 `invalid model selection` / `conflicts with --effort` | 旧版网关把带等级后缀的模型名和 `--effort` 一起传给了 agy。更新到最新版并重启网关;用 5.1 的脚本再选一次 1,让 Codex 只显示 agy 支持的等级 |
| Codex 对话时偶尔闪一下黑色控制台窗口 | 旧版网关下,agy 自带的后台自动更新(最多每 15 分钟一次)会以分离进程启动 `agy --bg-updater`,它打开的控制台窗口无法被网关隐藏。新版网关给它启动的 agy 设置了 `AGY_CLI_DISABLE_AUTO_UPDATE=true`,所以不再闪;代价是网关启动的 agy 不会自己更新,请偶尔在自己的终端里直接运行一次 `agy`(或 `agy update`)。想保留网关里的自动更新,在启动网关前把这个变量设成 `false`。如果升级后仍然闪,多半来自 Codex 自己执行命令(更新 Codex 到 0.159.2 以上并运行 `codex app-server daemon update --from-cli -y`)或你在 agy 里配置的 hooks |
| Codex 的模型菜单里还是 GPT 模型 | 没有写入模型列表。用 5.1 的脚本再选一次 1,然后完全退出并重新打开 Codex 桌面版 / IDE 插件 |
| 回答是一段纯文本,没有执行任何命令 | agy 没按约定输出 JSON,重试后网关降级为纯文本回复。日志里 `degraded: true`。换个说法再问,或用 `--record` 录下来反馈 |

## 9. 清理

- 网关状态目录:`%LOCALAPPDATA%\agy-relay`(密钥、可选配置、隔离工作目录 `ws\`)。隔离目录每次请求结束就删除,崩溃残留会在下次启动时清掉超过 24 小时的。
- 用 5.1 的脚本选 9(或 `node dist\cli.js codex-restore`)恢复 Codex 配置;手动配置的话,删掉 `config.toml` 里的 `[model_providers.agyrelay]` 段落,并把 `model_provider` 改回原值。
- 切换脚本的备份在 `%USERPROFILE%\.codex\backup-agy-relay\`,不再需要时可以删掉。
