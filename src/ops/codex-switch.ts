/**
 * Switches the user-level Codex config (~/.codex/config.toml) to the relay and back (`agy-relay codex-use`,
 * `agy-relay codex-restore`), keeping everything else in the file: MCP servers, project trust entries,
 * other providers, comments.
 *
 * The edit is line-based. A small scanner follows TOML strings, arrays and inline tables far enough to tell
 * real table headers and top-level keys from text inside values; nothing else in the file is reparsed or
 * reformatted.
 *
 * - use: removes the managed top-level keys (model, model_provider, ...) and any old agyrelay provider,
 *   then writes the relay's keys at the top of the file and its provider table at the end, each between
 *   marker comments. The first switch saves the original file and the replaced key lines in
 *   <codex home>/backup-agy-relay/. With a model catalog it also writes <codex home>/agy-relay-models.json
 *   and points `model_catalog_json` at it, so Codex lists the agy models and their thinking levels.
 * - restore: removes the same keys and table again and puts the saved key lines back. Anything else
 *   changed since the switch (for example a project trusted in the meantime) is kept.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { CODEX_PROVIDER_ID, type CodexConfigParts } from './snippet.js';

/** Top-level keys the relay sets; their previous lines are saved on switch and put back on restore. */
export const MANAGED_KEYS = [
  'model',
  'model_provider',
  'model_context_window',
  'model_auto_compact_token_limit',
  'model_catalog_json',
] as const;
export type ManagedKey = (typeof MANAGED_KEYS)[number];

export const MARK_BEGIN =
  '# >>> agy-relay (written by `agy-relay codex-use`; `agy-relay codex-restore` removes it)';
export const MARK_END = '# <<< agy-relay';
export const BACKUP_DIR_NAME = 'backup-agy-relay';
export const CATALOG_FILE_NAME = 'agy-relay-models.json';
const PROVIDER_PATH = `model_providers.${CODEX_PROVIDER_ID}`;

// ---------------------------------------------------------------- scanner

type Entry =
  | { kind: 'trivia'; start: number; end: number }
  | { kind: 'header'; start: number; end: number; table: string }
  | { kind: 'key'; start: number; end: number; table: string; key: string };

interface ScanState {
  ml: '"""' | "'''" | null;
  depth: number;
}

/** Advances the scanner over `text`, a value (or the rest of one) that may open or close strings and brackets. */
function scanValue(text: string, st: ScanState): void {
  let i = 0;
  while (i < text.length) {
    if (st.ml) {
      if (st.ml === '"""' && text[i] === '\\') {
        i += 2;
        continue;
      }
      if (text.startsWith(st.ml, i)) {
        i += 3;
        while (text[i] === st.ml[0]) i++; // up to two quotes may end the content
        st.ml = null;
        continue;
      }
      i++;
      continue;
    }
    const c = text[i];
    if (c === '#') return;
    if (c === '"' || c === "'") {
      const triple = c.repeat(3);
      if (text.startsWith(triple, i)) {
        st.ml = triple as ScanState['ml'];
        i += 3;
        continue;
      }
      i++;
      while (i < text.length && text[i] !== c) i += c === '"' && text[i] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (c === '[' || c === '{') st.depth++;
    else if ((c === ']' || c === '}') && st.depth > 0) st.depth--;
    i++;
  }
}

/** `a . "b" . 'c'` -> `a.b.c` (good enough for comparing names; no escapes in the names we look for). */
function normalizeName(raw: string): string {
  return raw
    .split('.')
    .map((p) => p.trim().replace(/^["']|["']$/g, ''))
    .join('.');
}

/** Splits `line` at the first `=` outside quotes; returns [key, value] or null. */
function splitKey(line: string): [string, string] | null {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '=') return [line.slice(0, i), line.slice(i + 1)];
    else if (c === '#') return null;
  }
  return null;
}

function scan(lines: string[]): Entry[] {
  const entries: Entry[] = [];
  const st: ScanState = { ml: null, depth: 0 };
  let table = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const last = entries[entries.length - 1];
    if ((st.ml || st.depth > 0) && last) {
      scanValue(line, st);
      last.end = i + 1;
      continue;
    }
    st.depth = 0;
    const t = line.trim();
    if (t === '' || t.startsWith('#')) {
      entries.push({ kind: 'trivia', start: i, end: i + 1 });
      continue;
    }
    if (t.startsWith('[')) {
      const inner = t.startsWith('[[') ? t.slice(2, t.indexOf(']]')) : t.slice(1, t.indexOf(']'));
      table = normalizeName(inner);
      entries.push({ kind: 'header', start: i, end: i + 1, table });
      continue;
    }
    const kv = splitKey(line);
    if (!kv) {
      entries.push({ kind: 'trivia', start: i, end: i + 1 }); // not valid TOML; leave it alone
      continue;
    }
    scanValue(kv[1], st);
    entries.push({ kind: 'key', start: i, end: i + 1, table, key: normalizeName(kv[0]) });
  }
  return entries;
}

function isRelayPath(p: string): boolean {
  return p === PROVIDER_PATH || p.startsWith(PROVIDER_PATH + '.');
}

function fullPath(e: { table: string; key: string }): string {
  return e.table ? `${e.table}.${e.key}` : e.key;
}

// ---------------------------------------------------------------- text edits

interface Text {
  lines: string[];
  eol: string;
  bom: boolean;
}

function splitText(text: string): Text {
  const bom = text.startsWith('\uFEFF');
  const body = bom ? text.slice(1) : text;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return { lines, eol, bom };
}

function joinText(t: Text): string {
  return (t.bom ? '\uFEFF' : '') + (t.lines.length ? t.lines.join(t.eol) + t.eol : '');
}

function trimBlankEdges(lines: string[]): string[] {
  let a = 0;
  let b = lines.length;
  while (a < b && (lines[a] ?? '').trim() === '') a++;
  while (b > a && (lines[b - 1] ?? '').trim() === '') b--;
  return lines.slice(a, b);
}

export interface StripResult {
  text: Text;
  /** Top-level managed key lines found outside the relay's marker blocks. */
  found: Partial<Record<ManagedKey, string[]>>;
  /** True when the file had the relay's provider table (or its marker blocks). */
  active: boolean;
  /** Top-level `profile = ...` line, if any (a profile can override model / model_provider). */
  profile?: string;
  /** Line in `text` where the first managed key (or the relay's top-level block) was; new keys go there. */
  anchor?: number;
}

/** Removes the relay's marker blocks, the managed top-level keys and every agyrelay provider entry. */
export function stripRelayConfig(input: string): StripResult {
  const text = splitText(input);
  const { lines } = text;
  const entries = scan(lines);
  const out: string[] = [];
  const found: StripResult['found'] = {};
  let active = false;
  let profile: string | undefined;
  let skipTable = false;
  let inMarker = false;
  let justRemovedBlock = false;
  let seenHeader = false;
  let anchor: number | undefined;

  for (const e of entries) {
    const chunk = lines.slice(e.start, e.end);
    const first = (chunk[0] ?? '').trim();
    if (e.kind === 'trivia' && first === MARK_BEGIN) {
      inMarker = true;
      active = true;
      if (!seenHeader) anchor ??= out.length;
      continue;
    }
    if (inMarker) {
      if (e.kind === 'trivia' && first === MARK_END) {
        inMarker = false;
        skipTable = false;
        justRemovedBlock = true;
        continue;
      }
      // Another table's header ends a block whose end marker was deleted by hand.
      if (e.kind !== 'header' || isRelayPath(e.table)) continue;
      inMarker = false;
    }
    if (justRemovedBlock) {
      justRemovedBlock = false;
      // drop the blank line written next to the block
      if (e.kind === 'trivia' && first === '' && (out[out.length - 1] ?? '').trim() === '') continue;
    }
    if (e.kind === 'header') {
      seenHeader = true;
      skipTable = isRelayPath(e.table);
      if (skipTable) {
        active = true;
        continue;
      }
    }
    if (e.kind === 'key') {
      if (skipTable || isRelayPath(fullPath(e))) {
        active = true;
        continue;
      }
      if (e.table === '' && (MANAGED_KEYS as readonly string[]).includes(e.key)) {
        found[e.key as ManagedKey] = chunk;
        anchor ??= out.length;
        continue;
      }
      if (e.table === '' && e.key === 'profile') profile = chunk.join(' ').trim();
    }
    // Comments and blank lines are kept, even inside an old agyrelay table: they may belong to the next table.
    out.push(...chunk);
  }
  const lead = out.findIndex((l) => l.trim() !== '');
  text.lines = trimBlankEdges(out);
  if (anchor !== undefined) anchor = Math.min(Math.max(0, anchor - Math.max(0, lead)), text.lines.length);
  return {
    text,
    found,
    active,
    ...(profile !== undefined ? { profile } : {}),
    ...(anchor !== undefined ? { anchor } : {}),
  };
}

/**
 * Writes the relay's settings into an already-stripped file: the top-level keys where the old ones were (else
 * at the top, followed by a blank line), the provider table at the end.
 */
function insertRelayConfig(s: StripResult, parts: CodexConfigParts): Text {
  const t = s.text;
  const top = [MARK_BEGIN, ...parts.topLevel, MARK_END];
  const tail = [MARK_BEGIN, ...parts.provider, MARK_END];
  const at = s.anchor ?? 0;
  const lines = [...t.lines.slice(0, at), ...top];
  if (at === 0 && t.lines.length) lines.push('');
  lines.push(...t.lines.slice(at), '', ...tail);
  return { ...t, lines: lines[0] === '' ? lines.slice(1) : lines };
}

/** Puts previously saved top-level lines back where the relay's keys were (else at the top). */
function insertPrevious(s: StripResult, previous: Partial<Record<ManagedKey, string[]>>): Text {
  const t = s.text;
  // keys in the order they had in the file (stripRelayConfig fills `found` in file order)
  const saved = (Object.keys(previous) as ManagedKey[])
    .filter((k) => (MANAGED_KEYS as readonly string[]).includes(k))
    .flatMap((k) => previous[k] ?? []);
  if (!saved.length) return t;
  const at = s.anchor ?? 0;
  // keys at the very top of the file are followed by a blank line before the first table
  if (at === 0 && (t.lines[0] ?? '').trim().startsWith('[')) saved.push('');
  return { ...t, lines: [...t.lines.slice(0, at), ...saved, ...t.lines.slice(at)] };
}

// ---------------------------------------------------------------- files

export interface SwitchState {
  version: 1;
  savedAt: string;
  /** Whether config.toml existed before the first switch. */
  configExisted: boolean;
  /** The managed key lines the switch replaced; restored verbatim. A missing key had no value. */
  previous: Partial<Record<ManagedKey, string[]>>;
}

export interface CodexPaths {
  home: string;
  config: string;
  backupDir: string;
  state: string;
  /** config.toml as it was before the first switch. */
  original: string;
  /** config.toml as it was before the most recent write by use or restore. */
  last: string;
  /** The model catalog codex-use writes. */
  catalog: string;
}

export function codexPaths(codexHome: string): CodexPaths {
  const backupDir = path.join(codexHome, BACKUP_DIR_NAME);
  return {
    home: codexHome,
    config: path.join(codexHome, 'config.toml'),
    backupDir,
    state: path.join(backupDir, 'state.json'),
    original: path.join(backupDir, 'original-config.toml'),
    last: path.join(backupDir, 'last-config.toml'),
    catalog: path.join(codexHome, CATALOG_FILE_NAME),
  };
}

/** $CODEX_HOME, else ~/.codex. */
export function defaultCodexHome(env: NodeJS.ProcessEnv, homedir: string, platform: NodeJS.Platform): string {
  if (env.CODEX_HOME) return env.CODEX_HOME;
  return (platform === 'win32' ? path.win32 : path.posix).join(homedir, '.codex');
}

function readState(file: string): SwitchState | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const s = JSON.parse(readFileSync(file, 'utf8')) as SwitchState;
    return s && s.version === 1 && typeof s.previous === 'object' ? s : undefined;
  } catch {
    return undefined;
  }
}

/** Writes next to the target and renames, so a crash never leaves a half-written config.toml. */
function writeAtomic(file: string, content: string): void {
  const tmp = `${file}.agy-relay-tmp`;
  writeFileSync(tmp, content, 'utf8');
  try {
    renameSync(tmp, file);
  } catch {
    // e.g. another program holds the file open on Windows; fall back to an in-place write
    writeFileSync(file, content, 'utf8');
    rmSync(tmp, { force: true });
  }
}

export interface UseResult {
  paths: CodexPaths;
  /** True when this run saved the original config (first switch, or after a manual undo). */
  savedOriginal: boolean;
  warnings: string[];
}

/** A TOML string for an absolute path; forward slashes, which Windows accepts, avoid TOML escapes. */
function tomlPath(p: string): string {
  return JSON.stringify(path.resolve(p).replace(/\\/g, '/'));
}

/**
 * Switches config.toml to the relay. `catalog` (a Codex model catalog, see codex-catalog.ts) is written next
 * to config.toml and referenced by `model_catalog_json`; without one, Codex keeps its own model list.
 */
export function codexUse(
  codexHome: string,
  parts: CodexConfigParts,
  catalog?: object,
  now = new Date(),
): UseResult {
  const paths = codexPaths(codexHome);
  if (!existsSync(paths.home)) {
    throw new Error(
      `Codex home not found: ${paths.home}. Start Codex once first, or pass --codex-home <dir>.`,
    );
  }
  const existed = existsSync(paths.config);
  const current = existed ? readFileSync(paths.config, 'utf8') : '';
  const stripped = stripRelayConfig(current);
  const warnings: string[] = [];
  mkdirSync(paths.backupDir, { recursive: true });

  let state = readState(paths.state);
  let savedOriginal = false;
  if (!state || !stripped.active) {
    // First switch, or the relay settings were removed by hand since: what is in the file now is the original.
    let previous = stripped.found;
    if (stripped.active) {
      // Relay settings without our saved state (e.g. pasted by hand): their values are not the user's original.
      previous = {};
      warnings.push(
        'config.toml already had agy relay settings but no saved original; codex-restore will remove the ' +
          'managed keys (Codex defaults) instead of restoring earlier values.',
      );
    }
    state = { version: 1, savedAt: now.toISOString(), configExisted: existed, previous };
    if (existed) copyFileSync(paths.config, paths.original);
    else rmSync(paths.original, { force: true });
    writeFileSync(paths.state, JSON.stringify(state, null, 2) + '\n', 'utf8');
    savedOriginal = true;
  }
  if (stripped.profile) {
    warnings.push(
      `config.toml sets a default profile (${stripped.profile}); a profile can override model and ` +
        'model_provider, so Codex may not use the relay. Remove that line or run `codex --profile ...` without it.',
    );
  }
  if (existed) copyFileSync(paths.config, paths.last);
  let withCatalog = parts;
  if (catalog) {
    writeAtomic(paths.catalog, JSON.stringify(catalog, null, 2) + '\n');
    withCatalog = {
      ...parts,
      topLevel: [...parts.topLevel, `model_catalog_json = ${tomlPath(paths.catalog)}`],
    };
  } else {
    rmSync(paths.catalog, { force: true });
  }
  writeAtomic(paths.config, joinText(insertRelayConfig(stripped, withCatalog)));
  return { paths, savedOriginal, warnings };
}

export interface RestoreResult {
  paths: CodexPaths;
  /** restored: saved lines put back; removed: relay settings removed, nothing saved to put back; none: nothing to do. */
  outcome: 'restored' | 'removed' | 'none';
  /** config.toml was deleted because it did not exist before the switch and nothing else is in it. */
  deletedConfig: boolean;
}

export function codexRestore(codexHome: string): RestoreResult {
  const paths = codexPaths(codexHome);
  const state = readState(paths.state);
  const existed = existsSync(paths.config);
  const current = existed ? readFileSync(paths.config, 'utf8') : '';
  const stripped = stripRelayConfig(current);
  if (!stripped.active) {
    // Nothing of ours in the file; drop a stale state so the next switch starts fresh.
    rmSync(paths.state, { force: true });
    return { paths, outcome: 'none', deletedConfig: false };
  }
  mkdirSync(paths.backupDir, { recursive: true });
  copyFileSync(paths.config, paths.last);
  const restored = insertPrevious(stripped, state?.previous ?? {});
  let deletedConfig = false;
  if (state && !state.configExisted && restored.lines.every((l) => l.trim() === '')) {
    rmSync(paths.config, { force: true });
    deletedConfig = true;
  } else {
    writeAtomic(paths.config, joinText(restored));
  }
  rmSync(paths.state, { force: true });
  rmSync(paths.catalog, { force: true });
  return { paths, outcome: state ? 'restored' : 'removed', deletedConfig };
}

/** Whether config.toml currently points Codex at the relay. */
export function codexUsesRelay(codexHome: string): boolean {
  const { config } = codexPaths(codexHome);
  return existsSync(config) && stripRelayConfig(readFileSync(config, 'utf8')).active;
}
