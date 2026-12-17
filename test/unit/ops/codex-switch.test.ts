import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../../src/types/index.js';
import {
  BACKUP_DIR_NAME,
  codexConfigParts,
  codexRestore,
  codexUse,
  codexUsesRelay,
  defaultCodexHome,
  MARK_BEGIN,
  runCli,
  stripRelayConfig,
  type CliIo,
} from '../../../src/ops/index.js';

let tmp: string;
let home: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'agy-relay-codex-'));
  home = path.join(tmp, '.codex');
  mkdirSync(home);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const parts = codexConfigParts(DEFAULT_CONFIG, 'gemini-4-hydrogen-medium');
const cfg = () => path.join(home, 'config.toml');
const read = () => readFileSync(cfg(), 'utf8');

/** A config like the ones Codex writes: a model, MCP servers, trusted projects, another provider. */
const ORIGINAL = `# my codex settings
model = "gpt-5.5"
model_reasoning_effort = "high"
approval_policy = "on-request"

[mcp_servers.docs]
command = "npx"
args = [
  "-y",
  "[not-a-header]",
]
env = { TOKEN_NAME = "x" }

[model_providers.deepseek]
name = "DeepSeek"
base_url = "https://api.deepseek.com"
note = """
[model_providers.agyrelay]
model = "inside a string"
"""

[projects.'F:\\github-myrechen2\\agy-relay']
trust_level = "trusted"
`;

/** Top-level keys only (everything before the first table header). */
function topLevel(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const end = lines.findIndex((l) => l.trim().startsWith('['));
  return lines.slice(0, end === -1 ? undefined : end).filter((l) => /^\s*[\w-]+\s*=/.test(l));
}

describe('codexUse / codexRestore', () => {
  it('switches to the relay, keeping everything else, and restores the original exactly', () => {
    writeFileSync(cfg(), ORIGINAL);
    const r = codexUse(home, parts);
    expect(r.savedOriginal).toBe(true);
    expect(r.warnings).toEqual([]);
    const used = read();
    expect(used.startsWith(`# my codex settings\n${MARK_BEGIN}\nmodel = "gemini-4-hydrogen-medium"\n`)).toBe(
      true,
    );
    expect(topLevel(used)).toEqual([
      'model = "gemini-4-hydrogen-medium"',
      'model_provider = "agyrelay"',
      'model_context_window = 64000',
      'model_auto_compact_token_limit = 50000',
      'model_reasoning_effort = "high"',
      'approval_policy = "on-request"',
    ]);
    expect(used).toContain(
      '[model_providers.agyrelay]\nname = "agy relay"\nbase_url = "http://127.0.0.1:8787/v1"',
    );
    expect(used).toContain('env_key = "AGY_RELAY_KEY"');
    // untouched: MCP servers (with a bracket inside an array), other providers, the string, project trust
    expect(used).toContain('  "[not-a-header]",\n]\nenv = { TOKEN_NAME = "x" }');
    expect(used).toContain('note = """\n[model_providers.agyrelay]\nmodel = "inside a string"\n"""');
    expect(used).toContain('[projects.\'F:\\github-myrechen2\\agy-relay\']\ntrust_level = "trusted"');
    expect(used.match(/^\[model_providers\.agyrelay\]$/gm)).toHaveLength(2); // ours + the one in the string
    expect(codexUsesRelay(home)).toBe(true);
    expect(readFileSync(path.join(home, BACKUP_DIR_NAME, 'original-config.toml'), 'utf8')).toBe(ORIGINAL);

    const back = codexRestore(home);
    expect(back.outcome).toBe('restored');
    expect(read()).toBe(ORIGINAL);
    expect(codexUsesRelay(home)).toBe(false);
    expect(existsSync(path.join(home, BACKUP_DIR_NAME, 'state.json'))).toBe(false);
  });

  it('round-trips a config without managed keys byte for byte, CRLF and BOM included', () => {
    const original = '\uFEFFapproval_policy = "never"\r\n\r\n[mcp_servers.a]\r\ncommand = "a"\r\n';
    writeFileSync(cfg(), original);
    codexUse(home, parts);
    expect(read().startsWith(`\uFEFF${MARK_BEGIN}\r\n`)).toBe(true);
    expect(read()).not.toMatch(/[^\r]\n/);
    codexRestore(home);
    expect(read()).toBe(original);
  });

  it('round-trips keys at the top of the file', () => {
    const original = 'model = "o3"\nmodel_provider = "openai"\n\n[tui]\nx = 1\n';
    writeFileSync(cfg(), original);
    codexUse(home, parts);
    expect(read()).toMatch(/^# >>> agy-relay[^\n]*\nmodel = "gemini[^]*# <<< agy-relay\n\n\[tui\]/);
    codexRestore(home);
    expect(read()).toBe(original);
  });

  it('switching twice keeps the first backup and refreshes the relay block', () => {
    writeFileSync(cfg(), ORIGINAL);
    codexUse(home, parts);
    const again = codexUse(
      home,
      codexConfigParts({ ...DEFAULT_CONFIG, listen: { host: '127.0.0.1', port: 9000 } }),
    );
    expect(again.savedOriginal).toBe(false);
    expect(read()).toContain('base_url = "http://127.0.0.1:9000/v1"');
    expect(read()).not.toContain(':8787');
    expect(read().match(/^model_provider = /gm)).toHaveLength(1);
    codexRestore(home);
    expect(topLevel(read())[0]).toBe('model = "gpt-5.5"');
  });

  it('keeps changes made while switched, such as a newly trusted project', () => {
    writeFileSync(cfg(), ORIGINAL);
    codexUse(home, parts);
    writeFileSync(cfg(), read() + '\n[projects.\'C:\\new\']\ntrust_level = "trusted"\n');
    codexRestore(home);
    expect(read()).toContain('[projects.\'C:\\new\']\ntrust_level = "trusted"');
    expect(read()).not.toContain('agyrelay"');
    expect(read()).not.toContain('agy-relay (');
  });

  it('creates config.toml when missing and deletes it again on restore', () => {
    codexUse(home, parts);
    expect(codexUsesRelay(home)).toBe(true);
    const back = codexRestore(home);
    expect(back).toMatchObject({ outcome: 'restored', deletedConfig: true });
    expect(existsSync(cfg())).toBe(false);
  });

  it('replaces a hand-pasted relay block without treating its values as the original', () => {
    writeFileSync(
      cfg(),
      'model = "gemini-x"\nmodel_provider = "agyrelay"\n\n[model_providers.agyrelay]\nname = "old"\nbase_url = "http://127.0.0.1:1/v1"\n',
    );
    const r = codexUse(home, parts);
    expect(r.warnings.join()).toMatch(/no saved original/);
    expect(read()).not.toContain('name = "old"');
    const back = codexRestore(home);
    expect(back.outcome).toBe('restored');
    expect(read()).toBe('');
  });

  it('restore without a saved state removes the relay settings (Codex defaults)', () => {
    writeFileSync(
      cfg(),
      'model_provider = "agyrelay"\n[model_providers."agyrelay"]\nname = "x"\n[tui]\nx = 1\n',
    );
    expect(codexRestore(home)).toMatchObject({ outcome: 'removed' });
    expect(read()).toBe('[tui]\nx = 1\n');
  });

  it('restore is a no-op when the relay is not configured', () => {
    writeFileSync(cfg(), ORIGINAL);
    expect(codexRestore(home).outcome).toBe('none');
    expect(read()).toBe(ORIGINAL);
  });

  it('warns about a default profile and refuses a missing Codex home', () => {
    writeFileSync(cfg(), 'profile = "work"\n');
    expect(codexUse(home, parts).warnings.join()).toMatch(/profile/);
    expect(() => codexUse(path.join(tmp, 'nope'), parts)).toThrow(/Codex home not found/);
  });
});

describe('codexUse with a model catalog', () => {
  it('writes the catalog, points model_catalog_json at it, and restore puts the old catalog back', () => {
    writeFileSync(cfg(), 'model_catalog_json = "/old/models.json"\nmodel = "deepseek-flash"\n');
    codexUse(home, parts, { models: [{ slug: 'x' }] });
    const file = path.join(home, 'agy-relay-models.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ models: [{ slug: 'x' }] });
    expect(read()).toContain(
      `model_catalog_json = ${JSON.stringify(path.resolve(file).replace(/\\/g, '/'))}`,
    );
    expect(read()).not.toContain('/old/models.json');
    codexRestore(home);
    expect(read()).toBe('model_catalog_json = "/old/models.json"\nmodel = "deepseek-flash"\n');
    expect(existsSync(file)).toBe(false);
  });
});

describe('stripRelayConfig', () => {
  it('removes inline and dotted agyrelay providers and survives a deleted end marker', () => {
    const s = stripRelayConfig(
      [
        MARK_BEGIN,
        'model = "g"',
        '[model_providers]',
        'agyrelay = { name = "x" }',
        'other = { name = "y" }',
        '[tui]',
        'a = 1',
      ].join('\n'),
    );
    expect(s.active).toBe(true);
    expect(s.text.lines).toEqual(['[model_providers]', 'other = { name = "y" }', '[tui]', 'a = 1']);
  });
});

describe('defaultCodexHome', () => {
  it('follows CODEX_HOME, else ~/.codex', () => {
    expect(defaultCodexHome({ CODEX_HOME: 'D:\\c' }, 'C:\\u', 'win32')).toBe('D:\\c');
    expect(defaultCodexHome({}, 'C:\\u', 'win32')).toBe('C:\\u\\.codex');
    expect(defaultCodexHome({}, '/h', 'linux')).toBe('/h/.codex');
  });
});

describe('CLI codex-use / codex-restore', () => {
  function io(platform: NodeJS.Platform, setUserEnv?: CliIo['setUserEnv']) {
    const out: string[] = [];
    const err: string[] = [];
    const env = { AGY_RELAY_HOME: path.join(tmp, 'state') };
    const value: CliIo = {
      env,
      cwd: tmp,
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
      host: { platform, env, homedir: tmp },
      ...(setUserEnv ? { setUserEnv } : {}),
    };
    return { value, out: () => out.join(''), err: () => err.join('') };
  }

  it('on Windows saves the key with setUserEnv and switches; restore undoes it', async () => {
    writeFileSync(cfg(), ORIGINAL);
    const saved: [string, string][] = [];
    const a = io('win32', (n, v) => saved.push([n, v]));
    expect(await runCli(['codex-use', '--model', 'gemini-pro', '--codex-home', home], a.value)).toBe(0);
    const key = readFileSync(path.join(tmp, 'state', 'relay-key'), 'utf8').trim();
    expect(saved).toEqual([['AGY_RELAY_KEY', key]]);
    expect(a.out()).toContain('Saved the relay key');
    expect(a.out()).not.toContain(key);
    expect(read()).toContain('model = "gemini-pro"');

    const b = io('win32');
    expect(await runCli(['codex-restore', '--codex-home', home], b.value)).toBe(0);
    expect(b.out()).toContain('back on its previous configuration');
    expect(topLevel(read())[0]).toBe('model = "gpt-5.5"');
  });

  it('elsewhere prints the export line; --codex-home picks the directory', async () => {
    const other = path.join(tmp, 'other-codex');
    mkdirSync(other);
    const a = io('linux');
    expect(await runCli(['codex-use', '--codex-home', other], a.value)).toBe(0);
    expect(a.out()).toMatch(/export AGY_RELAY_KEY='[\w-]+'/);
    expect(codexUsesRelay(other)).toBe(true);
    expect(existsSync(cfg())).toBe(false);
    const b = io('linux');
    expect(await runCli(['codex-restore', '--codex-home', other], b.value)).toBe(0);
    expect(codexUsesRelay(other)).toBe(false);
  });

  it('lists the models agy reports, or the built-in list when agy models fails', async () => {
    const a = io('linux');
    a.value.listAgyModels = () => Promise.resolve(['m-low', 'm-high', 'orchestrator']);
    expect(await runCli(['codex-use', '--codex-home', home, '--model', 'm-high'], a.value)).toBe(0);
    const catalog = () =>
      (
        JSON.parse(readFileSync(path.join(home, 'agy-relay-models.json'), 'utf8')) as {
          models: { slug: string }[];
        }
      ).models;
    expect(catalog().map((m) => m.slug)).toEqual(['m-high']);
    expect(a.out()).toContain('2 models from agy models');

    const b = io('linux');
    b.value.listAgyModels = () => Promise.reject(new Error('timed out'));
    expect(await runCli(['codex-use', '--codex-home', home], b.value)).toBe(0);
    expect(b.out()).toContain('agy models failed (timed out); using the built-in agy 1.5.32 list');
    expect(catalog()[0]!.slug).toBe('gemini-4-hydrogen-medium');
  });

  it('reports a missing Codex home with exit code 1', async () => {
    const a = io('linux');
    expect(await runCli(['codex-use', '--codex-home', path.join(tmp, 'missing')], a.value)).toBe(1);
    expect(a.err()).toContain('Codex home not found');
  });
});
