# ADR-002 · 实现语言:TypeScript(Node.js 22+)

- 状态:已接受
- 日期:2026-12-16

## 候选

| 语言 | 优点 | 缺点 |
|---|---|---|
| TypeScript / Node | Codex CLI 通过 npm 安装,用户机器上必然已有 Node;OpenAI SDK 有完整的 Responses 类型定义;官方 ACP TypeScript SDK;ajv 做 JSON Schema 校验很成熟;SSE/HTTP 简单;可用 `npm i -g` 分发 | 单文件分发需要 Node SEA 或 bun 编译 |
| Python | 写得快;FastAPI/pydantic | Windows 上需要额外安装 Python 与虚拟环境;子进程与信号处理在 Windows 上更别扭 |
| Go | 单个 exe,子进程管理好 | ACP/Responses 类型需要手写;团队后续 worker 协作成本略高 |
| Rust | 与 Codex 同语言,性能好 | 开发速度慢,对探索性项目不划算 |

## 决策

TypeScript,运行于 Node.js 22 LTS 及以上。HTTP 框架选 Fastify 或 Hono(实现时定,倾向 Hono:轻、SSE 友好);测试用 Vitest;校验用 ajv;代码风格 ESLint + Prettier。

## 后果

- 不引入新的运行时依赖。
- fake-agy(测试替身)同样用 Node 编写,通过 `node fake-agy.js` 或生成的 `.cmd` 包装在 Windows 上被当作 agy 调用。
