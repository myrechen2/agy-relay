# agy-relay: notes for contributors and coding agents

Local gateway: Codex CLI (Responses API) -> agy-relay -> official `agy` CLI. Read `README.md` first, then
`docs/02-technical-design.md` for the module you work on.

## Commands

- `npm ci` – install
- `npm run check` – typecheck + lint + format check + tests (run before every push)
- `npm test` / `npx vitest run test/unit/<file>` – tests
- `npm run build` – compile to `dist/`
- `npm run build && npm run e2e:codex -- --codex <path> [--backend acp]` – real Codex CLI against the relay + fake-agy (not in CI)

Node 22+, TypeScript (ESM, `NodeNext`; import local files with the `.js` extension).

## Rules

- **Module boundaries**: each module lives in `src/<module>/` and depends only on `src/types` plus the
  modules listed for it in docs/02 §3. Do not reach into another module's internals.
- **`src/types` is the contract.** Change it only together with docs/02 §4, in a separate PR.
- Tests that need agy must use the fake-agy from `test/kit/` (task T2). No test may spawn the real `agy`
  or need network access. Real Codex traffic samples are in `docs/fixtures/codex-0.178/`.
- Never pass `--dangerously-skip-permissions` or `-p` to agy, never run agy in the user's repository,
  never read files under `~/.gemini`. See `docs/adr/ADR-000` and `ADR-003`.
- Spawn child processes with `shell: false`; pass JSON to agy as file paths, never inline (Windows quoting).
- Logs must not contain the `authorization` header; prompt text only when `logPrompts` is on.
- Windows is the target platform; CI runs on ubuntu and windows.
