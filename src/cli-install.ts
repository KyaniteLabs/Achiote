import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readSync,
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
 * write; a file the writer cannot merge safely is never rewritten: the command prints the exact
 * block and exits non-zero.
 *
 * Client forms, each checked against the client's own documentation:
 * - Claude Code keeps user-scope stdio servers under `mcpServers` in `~/.claude.json`
 *   (https://code.claude.com/docs/en/mcp) and personal skills at `~/.claude/skills/<name>/SKILL.md`;
 *   a symlinked skill folder is followed (https://code.claude.com/docs/en/skills).
 * - Codex keeps MCP servers as `[mcp_servers.<name>]` in `~/.codex/config.toml`
 *   (https://developers.openai.com/codex/mcp) and user-scope skills at `~/.agents/skills/<name>`
 *   (https://developers.openai.com/codex/skills). The older `~/.codex/skills` location is marked
 *   deprecated in Codex's own loader and both locations are scanned; Codex shows two skills that
 *   share a name, so only the documented one is linked.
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

/** Root of the installed package: this file is `dist/cli-install.js` once built. */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const INSTALL_HELP = `achiote install — write the MCP settings and link the skill

Usage:
  achiote install --client <name>    claude-code | codex | hermes; asks nothing
  achiote install                    detects the clients on this machine, asks once, Enter = all

claude-code   mcpServers.achiote in ~/.claude.json; skill link ~/.claude/skills/achiote
codex         [mcp_servers.achiote] in ~/.codex/config.toml; skill link ~/.agents/skills/achiote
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
  /** Whether stdin is a terminal that can be asked. Default: process.stdin.isTTY. */
  isTTY?: boolean;
  /** The user's typed answer to the one question. Default: one line read from stdin. */
  answer?: string;
  /** Default: fs.symlinkSync. */
  symlink?: (target: string, linkPath: string, type: string) => void;
  /** Used where a symlink cannot be created. Default: a real recursive copy. */
  copy?: (target: string, linkPath: string, kind: LinkKind) => void;
  /** Default: spawnSync with inherited stdio. */
  spawn?: (
    command: string,
    args: readonly string[],
    options: { stdio: 'inherit' },
  ) => { status: number | null; error?: Error | undefined };
}

/** A file the writer must not rewrite; `block` is what the user would have to add by hand. */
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

const TOML_TABLE_HEADER = /^\s*\[/;
const TOML_ACHIOTE_HEADER = /^\s*\[\s*"?mcp_servers"?\s*\.\s*"?achiote"?\s*\]\s*(?:#.*)?$/;
const TOML_ACHIOTE_DOTTED_KEY = /^\s*"?mcp_servers"?\s*\.\s*"?achiote"?\s*\./;
const TOML_MULTILINE_STRING = /'''|"""/;

/**
 * Merge the `[mcp_servers.achiote]` table into the text of `config.toml`, line by line, so every
 * other table, key and comment is kept as written. An existing achiote table is removed (from its
 * header up to the next header) and the new one is appended. The merge is refused, and nothing
 * written, when the file cannot be read safely this way: a multi-line string, the dotted-key form
 * of the same table, or two achiote tables.
 */
export function mergeCodexToml(file: string, text: string, entry: string): string {
  const table = codexTable(entry);
  const block = table.join('\n');
  const lines = text.split('\n');
  const refuse = (why: string): InstallRefusal =>
    new InstallRefusal(`${file} ${why}; left untouched`, block);
  if (lines.some((line) => TOML_MULTILINE_STRING.test(line))) {
    throw refuse('uses multi-line strings, which this merge does not read');
  }
  const starts = lines
    .map((line, index) => (TOML_ACHIOTE_HEADER.test(line) ? index : -1))
    .filter((index) => index >= 0);
  if (starts.length > 1) throw refuse('holds more than one [mcp_servers.achiote] table');
  if (starts.length === 0 && lines.some((line) => TOML_ACHIOTE_DOTTED_KEY.test(line))) {
    throw refuse('defines mcp_servers.achiote with dotted keys');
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

interface WriteResult {
  state: 'written' | 'unchanged';
  backup: string | null;
}

/** Write `text` to `file`, keeping the existing file once as `<file>.achiote.bak`. */
function writeSettingsFile(file: string, text: string): WriteResult {
  const previous = existsSync(file) ? readFileSync(file, 'utf8') : null;
  if (previous === text) return { state: 'unchanged', backup: null };
  const backup = `${file}.achiote.bak`;
  let backedUp: string | null = null;
  if (previous !== null && !existsSync(backup)) {
    copyFileSync(file, backup);
    backedUp = backup;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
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

function symlinkUnsupported(error: NodeJS.ErrnoException): boolean {
  return error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'UNKNOWN';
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
    if (!symlinkUnsupported(error as NodeJS.ErrnoException)) throw error;
    (io.copy ?? copyFallback)(target, linkPath, kind);
    return 'copied';
  }
  return 'linked';
}

interface InstallContext {
  io: InstallIo;
  homedir: string;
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
  const file = path.join(homedir, '.claude.json');
  const text = mergeClaudeJson(file, existsSync(file) ? readFileSync(file, 'utf8') : '', ctx.entry);
  say(`claude-code: mcpServers.achiote in ${file} (${describeWrite(writeSettingsFile(file, text))})`);
  say(indented(JSON.stringify(claudeEntry(ctx.entry), null, 2)));
  const link = path.join(homedir, '.claude', 'skills', 'achiote');
  say(describeLink('claude-code', link, ctx.skillDir, ensureLink(link, ctx.skillDir, 'dir', io)));
}

function installCodex(ctx: InstallContext): void {
  const { io, homedir, say } = ctx;
  const file = path.join(homedir, '.codex', 'config.toml');
  const text = mergeCodexToml(file, existsSync(file) ? readFileSync(file, 'utf8') : '', ctx.entry);
  say(`codex: [mcp_servers.achiote] in ${file} (${describeWrite(writeSettingsFile(file, text))})`);
  say(indented(codexTable(ctx.entry).join('\n')));
  const link = path.join(homedir, '.agents', 'skills', 'achiote');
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

/** The clients whose homes exist: `<home>/.claude` or `.claude.json`, `<home>/.codex`, hermes. */
export function detectClients(homedir: string, hermesHome: string): InstallClient[] {
  const found: InstallClient[] = [];
  const has = (candidate: string): boolean => existsSync(path.join(homedir, candidate));
  if (has('.claude') || has('.claude.json')) found.push('claude-code');
  if (has('.codex')) found.push('codex');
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
  let targets: readonly InstallClient[];
  if (client !== undefined) {
    targets = [client as InstallClient];
  } else {
    const found = detectClients(homedir, hermesHome);
    if (found.length === 0) {
      warn(
        `No supported client found under ${homedir} (looked for .claude, .claude.json, .codex, ` +
          `.hermes). Pass --client ${INSTALL_CLIENTS.join(' | ')}.`,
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
        warn(`${target}: ${error.message}`);
        say('Add this block yourself:');
        say(indented(error.block));
      } else {
        warn(`${target}: ${(error as Error).message}`);
      }
    }
  }
  if (writesSettings && !failed) say(RESTART_LINE);
  return failed ? 1 : 0;
}
