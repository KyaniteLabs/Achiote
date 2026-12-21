import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `achiote install --client <name>`: writes the MCP settings and links the skill, so the user
 * runs one line instead of hand-editing a client config.
 *
 * Every writer is idempotent. An existing `achiote` entry is replaced, never duplicated; unrelated
 * keys and tables are kept; the file is backed up once as `<file>.achiote.bak` before the first
 * write, then replaced whole (a symlink is written through) and read back. A file the writer
 * cannot merge safely is never rewritten: the command names the line it stopped at, leaves the
 * decision with the user, prints the block it would have written for reference and exits non-zero.
 *
 * Client forms, each checked against the client's own documentation:
 * - Claude Code keeps user-scope stdio servers under `mcpServers` in `~/.claude.json`
 *   (https://code.claude.com/docs/en/mcp) and personal skills at `~/.claude/skills/<name>/SKILL.md`;
 *   a symlinked skill folder is followed (https://code.claude.com/docs/en/skills).
 * - Codex keeps MCP servers as `[mcp_servers.<name>]` in `config.toml` under its home, which is
 *   `CODEX_HOME` when that is set and `~/.codex` otherwise
 *   (https://learn.chatgpt.com/docs/config-file/environment-variables;
 *   https://developers.openai.com/codex/mcp), and user-scope skills at `$HOME/.agents/skills/<name>`,
 *   which does not move with `CODEX_HOME` (https://developers.openai.com/codex/skills). The older
 *   `skills/` folder under the Codex home is marked deprecated in Codex's own loader and both
 *   locations are scanned; Codex shows two skills that share a name, so only the documented one
 *   is linked.
 * - Hermes is not re-implemented: the README's one plugin line is printed and run.
 */

export const INSTALL_CLIENTS = ['claude-code', 'codex', 'hermes'] as const;
export type InstallClient = (typeof INSTALL_CLIENTS)[number];

// The README's Hermes line. Hermes spells a plugin's subdirectory inside the identifier
// (`owner/repo#path`, hermes_cli/plugins_cmd.py::_resolve_git_url); it has no `--subdir` flag.
export const HERMES_INSTALL_ARGS = ['plugins', 'install', 'KyaniteLabs/Achiote#plugins/achiote'];
export const HERMES_INSTALL_LINE = `hermes ${HERMES_INSTALL_ARGS.join(' ')}`;
export const RESTART_LINE =
  'Restart the host AI session, then test with: achiote ask "list what you can do" --json';
/** What a refusal says after its diagnosis: the file is intact, the next move is the user's. */
const REFUSAL_KEPT_LINE = 'Nothing was written; the file stays exactly as it was.';
const REFUSAL_NEXT_LINE =
  'Your call: fix what the line above names, then run this command again; it then writes the block below.';
const REFUSAL_BLOCK_LINE = 'For reference, what this command would have written:';

/** Root of the installed package: this file is `dist/cli-install.js` once built. */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const INSTALL_HELP = `achiote install — write the MCP settings and link the skill

Usage:
  achiote install --client <name>    claude-code | codex | hermes; asks nothing
  achiote install                    detects the clients on this machine, asks once, Enter = all

claude-code   mcpServers.achiote in ~/.claude.json; skill link ~/.claude/skills/achiote
codex         [mcp_servers.achiote] in $CODEX_HOME/config.toml (default ~/.codex/config.toml);
              skill link ~/.agents/skills/achiote
hermes        runs: ${HERMES_INSTALL_LINE}

An existing achiote entry is replaced, never duplicated; other entries are kept; each file is backed
up once as <file>.achiote.bak before its first write.`;

type LinkKind = 'dir' | 'file';
type LinkResult = 'linked' | 'copied' | 'kept';

export interface InstallIo {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  /** Home directory the writers target. Default: os.homedir(). */
  homedir?: string;
  /** Root of the installed package. Default: the package this module ships in. */
  packageRoot?: string;
  /** Hermes home, used only to detect the client. Default: $HERMES_HOME, else <homedir>/.hermes. */
  hermesHome?: string;
  /**
   * Codex home, where `config.toml` lives and which detects the client. Default: $CODEX_HOME when
   * set, else <homedir>/.codex — the same rule Codex applies.
   */
  codexHome?: string;
  /** Whether stdin is a terminal that can be asked. Default: process.stdin.isTTY. */
  isTTY?: boolean;
  /** The user's typed answer to the one question. Default: one line read from stdin. */
  answer?: string;
  /** Default: fs.symlinkSync. */
  symlink?: (target: string, linkPath: string, type: string) => void;
  /** Used where a symlink cannot be created. Default: a real recursive copy. */
  copy?: (target: string, linkPath: string, kind: LinkKind) => void;
  /** How a settings file is read, before the merge and again after the write. Default: readFileSync. */
  read?: (file: string) => string;
  /** Default: spawnSync with inherited stdio. */
  spawn?: (
    command: string,
    args: readonly string[],
    options: { stdio: 'inherit' },
  ) => { status: number | null; error?: Error | undefined };
}

/**
 * A file the writer must not rewrite. The message names the line it stopped at; `block` is what
 * the command would have written, printed for reference after the decision is left to the user.
 */
export class InstallRefusal extends Error {
  readonly block: string;

  constructor(message: string, block: string) {
    super(message);
    this.name = 'InstallRefusal';
    this.block = block;
  }
}

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The entry both clients launch: `node <absolute path of this package's dist/index.js>`. */
export function claudeEntry(entry: string): { command: string; args: string[] } {
  return { command: 'node', args: [entry] };
}

/** A TOML basic string: backslashes, quotes and control characters escaped. */
export function tomlString(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(
      /[\u0000-\u001f]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
  return `"${escaped}"`;
}

/** The `[mcp_servers.achiote]` table the Codex writer appends, one line per element. */
export function codexTable(entry: string): string[] {
  return [
    '[mcp_servers.achiote]',
    'command = "node"',
    `args = [${tomlString(entry)}]`,
    'enabled = true',
    'startup_timeout_sec = 10',
  ];
}

/**
 * Merge `mcpServers.achiote` into the text of `~/.claude.json`. Every other key survives with its
 * value and its position. A file that is not a JSON object, or whose `mcpServers` is not an object,
 * is refused; an empty file starts a fresh object.
 */
export function mergeClaudeJson(file: string, text: string, entry: string): string {
  const entryBlock = claudeEntry(entry);
  const block = JSON.stringify(entryBlock, null, 2);
  let root: unknown = {};
  if (text.trim() !== '') {
    try {
      root = JSON.parse(text);
    } catch {
      throw new InstallRefusal(`${file} is not valid JSON; left untouched`, block);
    }
  }
  if (!isPlainObject(root)) {
    throw new InstallRefusal(`${file} does not hold a JSON object; left untouched`, block);
  }
  const servers = root.mcpServers;
  if (servers !== undefined && !isPlainObject(servers)) {
    throw new InstallRefusal(`mcpServers in ${file} is not an object; left untouched`, block);
  }
  root.mcpServers = { ...(servers ?? {}), achiote: entryBlock };
  return `${JSON.stringify(root, null, 2)}\n`;
}

/** True when the text of `~/.claude.json` holds exactly the entry for `mcpServers.achiote`. */
export function claudeJsonHoldsEntry(text: string, entry: string): boolean {
  try {
    const root: unknown = JSON.parse(text);
    return (
      isPlainObject(root) &&
      isPlainObject(root.mcpServers) &&
      JSON.stringify(root.mcpServers.achiote) === JSON.stringify(claudeEntry(entry))
    );
  } catch {
    return false;
  }
}

const TOML_TABLE_HEADER = /^\s*\[/;
/** The one header this merge replaces, as Codex writes it; keys may be bare or `"quoted"`. */
const TOML_ACHIOTE_HEADER = /^\s*\[\s*"?mcp_servers"?\s*\.\s*"?achiote"?\s*\]\s*(?:#.*)?$/;
const TOML_MULTILINE_STRING = /'''|"""/;
/** A key line whose value opens an inline table (`mcp_servers = { … }`). */
const TOML_INLINE_TABLE_VALUE = /=\s*\{/;
const TOML_BARE_KEY = /^[A-Za-z0-9_-]+/;
const ACHIOTE_PATH = ['mcp_servers', 'achiote'] as const;

/** One segment of a TOML key, read as written: its name and the rest of the line. */
function tomlKeySegment(text: string): { name: string; rest: string } | null {
  const bare = TOML_BARE_KEY.exec(text);
  if (bare) return { name: bare[0], rest: text.slice(bare[0].length) };
  const quote = text[0];
  if ((quote !== '"' && quote !== "'") || text.length < 2) return null;
  const end = text.indexOf(quote, 1);
  if (end < 0) return null;
  const name = text.slice(1, end);
  // An escaped basic string could spell any name once decoded; it is not read.
  if (quote === '"' && name.includes('\\')) return null;
  return { name, rest: text.slice(end + 1) };
}

interface TomlKeyLine {
  /** The key path with every segment unquoted: `mcp_servers` and `"mcp_servers"` are the same. */
  path: string[];
  /** `header` is `[a.b]`, `array` is `[[a.b]]`, `key` is `a.b = value`. */
  kind: 'header' | 'array' | 'key';
}

/**
 * The key path a TOML line declares. Null for a blank or comment line, for anything that is not
 * a header or a `key = value` line, and for a key that cannot be read as written.
 */
function tomlKeyLine(line: string): TomlKeyLine | null {
  let rest = line.trim();
  if (rest === '' || rest.startsWith('#')) return null;
  let kind: TomlKeyLine['kind'] = 'key';
  if (rest.startsWith('[[')) {
    kind = 'array';
    rest = rest.slice(2);
  } else if (rest.startsWith('[')) {
    kind = 'header';
    rest = rest.slice(1);
  }
  const path: string[] = [];
  for (;;) {
    const segment = tomlKeySegment(rest.trimStart());
    if (!segment) return null;
    path.push(segment.name);
    rest = segment.rest.trimStart();
    if (rest.startsWith('.')) {
      rest = rest.slice(1);
    } else if (kind === 'key' ? rest.startsWith('=') : rest.startsWith(']')) {
      break;
    } else {
      return null;
    }
  }
  if (kind !== 'key') {
    if (kind === 'array' && !rest.startsWith(']]')) return null;
    rest = rest.slice(kind === 'array' ? 2 : 1).trimStart();
    if (rest !== '' && !rest.startsWith('#')) return null;
  }
  return { path, kind };
}

const isAchiote = (path: readonly string[]): boolean =>
  path.length >= ACHIOTE_PATH.length &&
  ACHIOTE_PATH.every((segment, index) => path[index] === segment);

/**
 * Merge the `[mcp_servers.achiote]` table into the text of `config.toml`, line by line, so every
 * other table, key and comment is kept as written. An existing achiote table is removed (from its
 * header up to the next header) and the new one is appended. The merge is refused, and nothing
 * written, when the file already defines `mcp_servers.achiote` any other way (a dotted key, an
 * inline table, a key inside `[mcp_servers]`, a single-quoted or `[[...]]` header), or when a root
 * key defines `mcp_servers` itself as one value, which no table can be added inside (Codex:
 * "cannot extend value of type inline table with a dotted key"), so the written file can never
 * hold two definitions or a value the loader rejects; a multi-line string is refused as unreadable.
 * Every refusal names the line it stopped at. A `[mcp_servers.achiote.<sub>]` table is kept, and the
 * appended table completes it.
 */
export function mergeCodexToml(file: string, text: string, entry: string): string {
  const table = codexTable(entry);
  const block = table.join('\n');
  const lines = text.split('\n');
  const refuse = (why: string): InstallRefusal =>
    new InstallRefusal(`${file} ${why}; left untouched`, block);
  const multiline = lines.findIndex((line) => TOML_MULTILINE_STRING.test(line));
  if (multiline !== -1) {
    throw refuse(`line ${multiline + 1} opens a multi-line string, which this merge does not read`);
  }
  const starts: number[] = [];
  let current: string[] = [];
  for (const [index, line] of lines.entries()) {
    const declared = tomlKeyLine(line);
    if (!declared) continue;
    if (declared.kind === 'key') {
      const full = [...current, ...declared.path];
      // A root key that defines mcp_servers itself (as an inline table or any other single value)
      // leaves no table to add inside: the appended [mcp_servers.achiote] would be a second
      // declaration, which every TOML loader rejects.
      if (current.length === 0 && declared.path.length === 1 && declared.path[0] === ACHIOTE_PATH[0]) {
        throw refuse(
          `line ${index + 1} defines mcp_servers itself as ${
            TOML_INLINE_TABLE_VALUE.test(line) ? 'an inline table' : 'a single value'
          } (${line.trim()}); this merge cannot add the [mcp_servers.achiote] table inside it`,
        );
      }
      if (!isAchiote(current) && isAchiote(full)) {
        throw refuse(
          full.length === ACHIOTE_PATH.length
            ? `line ${index + 1} defines mcp_servers.achiote as an inline table (${line.trim()})`
            : `line ${index + 1} defines mcp_servers.achiote with a dotted key (${line.trim()})`,
        );
      }
      continue;
    }
    current = declared.path;
    if (!isAchiote(current) || current.length > ACHIOTE_PATH.length) continue;
    if (declared.kind === 'array' || !TOML_ACHIOTE_HEADER.test(line)) {
      throw refuse(
        `line ${index + 1} declares mcp_servers.achiote with a header this merge does not replace ` +
          `(${line.trim()})`,
      );
    }
    starts.push(index);
  }
  if (starts.length > 1) {
    throw refuse(
      `lines ${starts.map((index) => index + 1).join(' and ')} each open a [mcp_servers.achiote] table`,
    );
  }
  let kept = lines;
  if (starts.length === 1) {
    const start = starts[0];
    let end = start + 1;
    while (end < lines.length && !TOML_TABLE_HEADER.test(lines[end])) end += 1;
    // The span runs up to the next header, so the blank line before that header goes with it and
    // the blank line that separated the old table from what precedes it stays as the one separator.
    kept = lines.slice(0, start).concat(lines.slice(end));
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();
  const head = kept.join('\n');
  return head === '' ? `${block}\n` : `${head}\n\n${block}\n`;
}

/**
 * True when a second merge of `text` would change nothing: its one achiote definition is the
 * table this command writes, for this `entry`.
 */
export function codexTomlHoldsEntry(file: string, text: string, entry: string): boolean {
  try {
    return mergeCodexToml(file, text, entry) === text;
  } catch {
    return false;
  }
}

interface WriteResult {
  state: 'written' | 'unchanged';
  backup: string | null;
}

/** How a settings file is read: the caller's reader, else `readFileSync` as UTF-8. */
function settingsReader(io: InstallIo): (file: string) => string {
  return io.read ?? ((target: string): string => readFileSync(target, 'utf8'));
}

/**
 * Write `text` to a settings file that comes to hold other servers' secrets. The existing file is
 * kept once as `<file>.achiote.bak` before anything moves; a new file is 0o600 and an existing one
 * keeps its mode. A regular file is replaced whole (written beside the target, then renamed over
 * it), so an interrupted write leaves the old file intact; a symlink is written through, since
 * replacing it would detach a config the user keeps elsewhere. The file is then read back: it must
 * be exactly `text` and hold the entry (`holds`), or the command fails and names the backup.
 */
function writeSettingsFile(
  file: string,
  text: string,
  holds: (onDisk: string) => boolean,
  io: InstallIo,
): WriteResult {
  const read = settingsReader(io);
  const previous = existsSync(file) ? read(file) : null;
  if (previous === text) return { state: 'unchanged', backup: null };
  const backup = `${file}.achiote.bak`;
  let backedUp: string | null = null;
  if (previous !== null && !existsSync(backup)) {
    copyFileSync(file, backup);
    backedUp = backup;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const mode = previous === null ? 0o600 : statSync(file).mode & 0o777;
  if (previous !== null && lstatSync(file).isSymbolicLink()) {
    writeFileSync(file, text, { mode });
  } else {
    const temp = `${file}.achiote.tmp`;
    writeFileSync(temp, text, { mode });
    // `mode` is masked by the umask at creation; the file's own mode is what is kept.
    chmodSync(temp, mode);
    try {
      renameSync(temp, file);
    } catch (error) {
      unlinkSync(temp);
      if (!unsupportedHere(error as NodeJS.ErrnoException)) throw error;
      writeFileSync(file, text, { mode });
    }
  }
  const onDisk = read(file);
  if (onDisk !== text || !holds(onDisk)) {
    throw new Error(
      `${file} was written but does not read back as the achiote entry` +
        (backedUp ? `; the previous file is at ${backedUp}` : ''),
    );
  }
  return { state: 'written', backup: backedUp };
}

function describeWrite(result: WriteResult): string {
  if (result.state === 'unchanged') return 'already up to date';
  return result.backup ? `written; previous file kept as ${result.backup}` : 'written';
}

function copyFallback(target: string, linkPath: string, kind: LinkKind): void {
  if (kind === 'dir') cpSync(target, linkPath, { recursive: true });
  else copyFileSync(target, linkPath);
}

/** An operation this platform or filesystem does not allow: the caller has a plainer way. */
function unsupportedHere(error: NodeJS.ErrnoException): boolean {
  return (
    error.code === 'EPERM' ||
    error.code === 'EACCES' ||
    error.code === 'EBUSY' ||
    error.code === 'UNKNOWN'
  );
}

/**
 * Point `linkPath` at `target`. An existing link is re-pointed; an existing real file or directory
 * is the user's and is left alone (`kept`); where a symlink cannot be created the target is
 * copied (`copied`).
 */
function ensureLink(
  linkPath: string,
  target: string,
  kind: LinkKind,
  io: InstallIo,
): LinkResult {
  mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) return 'kept';
    unlinkSync(linkPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const type = kind === 'dir' ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file';
  try {
    (io.symlink ?? symlinkSync)(target, linkPath, type);
  } catch (error) {
    if (!unsupportedHere(error as NodeJS.ErrnoException)) throw error;
    (io.copy ?? copyFallback)(target, linkPath, kind);
    return 'copied';
  }
  return 'linked';
}

interface InstallContext {
  io: InstallIo;
  homedir: string;
  /** The Codex home: `CODEX_HOME` when set, else `<homedir>/.codex`. */
  codexHome: string;
  /** This package's `skill/` directory. */
  skillDir: string;
  /** This package's `dist/index.js`. */
  entry: string;
  say: (line: string) => void;
}

const indented = (text: string): string =>
  text
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n');

function describeLink(
  client: string,
  link: string,
  target: string,
  result: LinkResult,
): string {
  if (result === 'kept') return `${client}: ${link} exists and is not a link; left as is`;
  const how = result === 'copied' ? ' (copied: symlinks are not supported here)' : '';
  return `${client}: skill link ${link} -> ${target}${how}`;
}

function installClaudeCode(ctx: InstallContext): void {
  const { io, homedir, say } = ctx;
  const read = settingsReader(io);
  const file = path.join(homedir, '.claude.json');
  const text = mergeClaudeJson(file, existsSync(file) ? read(file) : '', ctx.entry);
  const result = writeSettingsFile(file, text, (onDisk) => claudeJsonHoldsEntry(onDisk, ctx.entry), io);
  say(`claude-code: mcpServers.achiote in ${file} (${describeWrite(result)})`);
  say(indented(JSON.stringify(claudeEntry(ctx.entry), null, 2)));
  const link = path.join(homedir, '.claude', 'skills', 'achiote');
  say(describeLink('claude-code', link, ctx.skillDir, ensureLink(link, ctx.skillDir, 'dir', io)));
}

function installCodex(ctx: InstallContext): void {
  const { io, say } = ctx;
  const read = settingsReader(io);
  const file = path.join(ctx.codexHome, 'config.toml');
  const text = mergeCodexToml(file, existsSync(file) ? read(file) : '', ctx.entry);
  const result = writeSettingsFile(
    file,
    text,
    (onDisk) => codexTomlHoldsEntry(file, onDisk, ctx.entry),
    io,
  );
  say(`codex: [mcp_servers.achiote] in ${file} (${describeWrite(result)})`);
  say(indented(codexTable(ctx.entry).join('\n')));
  const link = path.join(ctx.homedir, '.agents', 'skills', 'achiote');
  say(describeLink('codex', link, ctx.skillDir, ensureLink(link, ctx.skillDir, 'dir', io)));
}

function installHermes(ctx: InstallContext): void {
  ctx.say(`hermes: ${HERMES_INSTALL_LINE}`);
  const spawn = ctx.io.spawn ?? spawnSync;
  const result = spawn('hermes', HERMES_INSTALL_ARGS, { stdio: 'inherit' });
  if (result.error) {
    throw new Error(`could not run hermes (${result.error.message}); run the line above yourself`);
  }
  if (result.status !== 0) {
    throw new Error(`hermes exited with status ${result.status}; run the line above yourself`);
  }
}

const INSTALLERS: Record<InstallClient, (ctx: InstallContext) => void> = {
  'claude-code': installClaudeCode,
  codex: installCodex,
  hermes: installHermes,
};

/**
 * The clients whose homes exist: `<home>/.claude` or `.claude.json`, the Codex home (`CODEX_HOME`
 * when set — Codex then no longer reads `~/.codex`, so that folder does not count), hermes.
 */
export function detectClients(
  homedir: string,
  hermesHome: string,
  codexHome: string,
): InstallClient[] {
  const found: InstallClient[] = [];
  const has = (candidate: string): boolean => existsSync(path.join(homedir, candidate));
  if (has('.claude') || has('.claude.json')) found.push('claude-code');
  if (existsSync(codexHome)) found.push('codex');
  if (existsSync(hermesHome)) found.push('hermes');
  return found;
}

function readStdinLine(): string {
  const byte = Buffer.alloc(1);
  let line = '';
  for (;;) {
    const count = readSync(0, byte, 0, 1, null);
    if (count === 0) break;
    const char = byte.toString('utf8');
    if (char === '\n') break;
    line += char;
  }
  return line;
}

function askWhich(found: readonly InstallClient[], io: InstallIo): InstallClient[] {
  const names = found.join(', ');
  io.stdout.write(`Install for [all found: ${names}]? Enter = all\n`);
  const answer = (io.answer ?? readStdinLine()).trim();
  if (answer === '') return [...found];
  const wanted = [...new Set(answer.split(/[\s,]+/).filter(Boolean))];
  const unknown = wanted.filter((name) => !found.includes(name as InstallClient));
  if (unknown.length > 0) throw new UsageError(`Unknown client "${unknown[0]}". Found here: ${names}.`);
  return wanted as InstallClient[];
}

/**
 * Run `achiote install <argv>`. Exit codes: 0 when every requested client is set up, 1 when a
 * client was refused or failed, 2 for a usage error.
 */
export function runInstallCommand(argv: readonly string[], io: InstallIo): number {
  const say = (line: string): void => {
    io.stdout.write(`${line}\n`);
  };
  const warn = (line: string): void => {
    io.stderr.write(`${line}\n`);
  };
  let client: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--client' || arg.startsWith('--client=')) {
      const value: string | undefined =
        arg === '--client' ? argv[index + 1] : arg.slice('--client='.length);
      if (value === undefined || value.startsWith('-')) {
        warn(`--client needs a name: ${INSTALL_CLIENTS.join(' | ')}.`);
        return 2;
      }
      client = value;
      if (arg === '--client') index += 1;
    } else if (arg === '--help' || arg === '-h') {
      say(INSTALL_HELP);
      return 0;
    } else {
      warn(`Unknown option: ${arg}\n\n${INSTALL_HELP}`);
      return 2;
    }
  }
  if (client !== undefined && !INSTALL_CLIENTS.includes(client as InstallClient)) {
    warn(`Unknown client "${client}". Supported: ${INSTALL_CLIENTS.join(', ')}.`);
    return 2;
  }

  const homedir = io.homedir ?? os.homedir();
  const packageRoot = io.packageRoot ?? PACKAGE_ROOT;
  const hermesHome = io.hermesHome ?? process.env.HERMES_HOME ?? path.join(homedir, '.hermes');
  // The same rule Codex applies: CODEX_HOME names the root, and an empty value is no value.
  const codexHome = io.codexHome || process.env.CODEX_HOME || path.join(homedir, '.codex');
  let targets: readonly InstallClient[];
  if (client !== undefined) {
    targets = [client as InstallClient];
  } else {
    const found = detectClients(homedir, hermesHome, codexHome);
    if (found.length === 0) {
      warn(
        `No supported client found under ${homedir} (looked for .claude, .claude.json, ${codexHome}, ` +
          `${hermesHome}). Pass --client ${INSTALL_CLIENTS.join(' | ')}.`,
      );
      return 1;
    }
    if (io.isTTY ?? Boolean(process.stdin.isTTY)) {
      try {
        targets = askWhich(found, io);
      } catch (error) {
        if (!(error instanceof UsageError)) throw error;
        warn(error.message);
        return 2;
      }
    } else {
      say(`Not a terminal: taking the default, all found (${found.join(', ')}).`);
      targets = found;
    }
  }

  const entry = path.join(packageRoot, 'dist', 'index.js');
  const ctx: InstallContext = {
    io,
    homedir,
    codexHome,
    skillDir: path.join(packageRoot, 'skill'),
    entry,
    say,
  };
  const writesSettings = targets.some((target) => target !== 'hermes');
  if (writesSettings && packageRoot.split(path.sep).includes('_npx')) {
    say(
      'note: this package runs from the npx cache, which npm may delete. For a stable path run ' +
        'npm install -g achiote, then achiote install again.',
    );
  }
  let failed = false;
  for (const target of targets) {
    try {
      INSTALLERS[target](ctx);
    } catch (error) {
      failed = true;
      if (error instanceof InstallRefusal) {
        // The diagnosis names the line; what happens next is the user's decision, not a paste.
        // The block is printed afterwards, for reference only.
        warn(`${target}: ${error.message}`);
        say(REFUSAL_KEPT_LINE);
        say(REFUSAL_NEXT_LINE);
        say(REFUSAL_BLOCK_LINE);
        say(indented(error.block));
      } else {
        warn(`${target}: ${(error as Error).message}`);
      }
    }
  }
  if (writesSettings && !failed) say(RESTART_LINE);
  return failed ? 1 : 0;
}
