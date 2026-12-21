/**
 * `achiote install` (src/cli-install.ts). Pins the acceptance of card t_9a4a66db: one command
 * writes the MCP settings and links the skill, so neither hand path (pasting JSON, building a
 * config.toml path) is left to the user. Every test runs against a temp HOME and a temp package
 * root:
 *   - first write, re-run idempotence (no duplicate entry), unrelated keys and tables preserved,
 *     the once-only backup, the unparseable-file refusal, and the skill link target, per client;
 *   - Codex's `CODEX_HOME` root (default `~/.codex`), detected and written where Codex reads it;
 *   - the write itself for a credential-bearing file: replaced whole, mode kept, a symlink
 *     written through, the written file read back as the one achiote entry;
 *   - a refusal that names the line and leaves the decision with the user, never a paste block;
 *   - the one-line ask without `--client` (Enter = all found), the usage errors, the Hermes line;
 *   - exit codes: 0 set up, 1 refused or failed, 2 usage.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HERMES_INSTALL_ARGS,
  HERMES_INSTALL_LINE,
  RESTART_LINE,
  type InstallIo,
  claudeJsonHoldsEntry,
  codexTable,
  codexTomlHoldsEntry,
  detectClients,
  mergeClaudeJson,
  mergeCodexToml,
  runInstallCommand,
  tomlString,
} from '../src/cli-install.js';

interface Run {
  code: number;
  out: string;
  err: string;
}

let home: string;
let pkg: string;

function collector(): { stream: { write(chunk: string): boolean }; text: () => string } {
  let buffer = '';
  return {
    stream: {
      write: (chunk: string) => {
        buffer += chunk;
        return true;
      },
    },
    text: () => buffer,
  };
}

function run(argv: string[], extra: Partial<InstallIo> = {}): Run {
  const out = collector();
  const err = collector();
  const code = runInstallCommand(argv, {
    stdout: out.stream,
    stderr: err.stream,
    homedir: home,
    packageRoot: pkg,
    hermesHome: path.join(home, '.hermes'),
    // Pinned, so a CODEX_HOME exported in the developer's shell can never point a test at a live
    // Codex root. The cases that exercise the environment pass `codexHome: undefined`.
    codexHome: path.join(home, '.codex'),
    isTTY: true,
    ...extra,
  });
  return { code, out: out.text(), err: err.text() };
}

const read = (file: string): string => fs.readFileSync(file, 'utf8');
const exists = (file: string): boolean => fs.existsSync(file);
function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const mode = (file: string): number => fs.statSync(file).mode & 0o777;

const claudeFile = (): string => path.join(home, '.claude.json');
const claudeLink = (): string => path.join(home, '.claude', 'skills', 'achiote');
const codexFile = (): string => path.join(home, '.codex', 'config.toml');
const codexLink = (): string => path.join(home, '.agents', 'skills', 'achiote');
const entry = (root = pkg): string => path.join(root, 'dist', 'index.js');
const claudeEntryText = (root = pkg): string =>
  JSON.stringify({ command: 'node', args: [entry(root)] }, null, 2);
const codexTableText = (root = pkg): string => `${codexTable(entry(root)).join('\n')}\n`;
const hermesSpawnOk = (): { status: number } => ({ status: 0 });
/** The command prints every block with two extra spaces of indentation. */
const indent = (text: string): string =>
  text
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n');
/** A refusal names the line, keeps the file, and leaves the decision with the user. */
const REFUSAL_KEPT = 'Nothing was written; the file stays exactly as it was.';
const REFUSAL_NEXT =
  'Your call: fix what the line above names, then run this command again; it then writes the block below.';
const REFUSAL_BLOCK = 'For reference, what this command would have written:';
/** No refusal tells the user to paste a block; the block is reference after the decision line. */
function expectRefusalFraming(r: Run): void {
  expect(r.out).not.toContain('Add this block yourself');
  const at = r.out.indexOf(REFUSAL_KEPT);
  expect(at).toBeGreaterThan(-1);
  expect(r.out.slice(at)).toContain(`${REFUSAL_NEXT}\n${REFUSAL_BLOCK}\n`);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'achiote-install-home-'));
  pkg = fs.mkdtempSync(path.join(os.tmpdir(), 'achiote-install-pkg-'));
  write(path.join(pkg, 'skill', 'SKILL.md'), '---\nname: achiote\n---\n');
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(pkg, { recursive: true, force: true });
});

describe('achiote install --client claude-code', () => {
  it('first write: creates ~/.claude.json with mcpServers.achiote and no backup', () => {
    const r = run(['--client', 'claude-code']);
    expect(r.code).toBe(0);
    expect(JSON.parse(read(claudeFile()))).toEqual({
      mcpServers: { achiote: { command: 'node', args: [entry()] } },
    });
    expect(exists(`${claudeFile()}.achiote.bak`)).toBe(false);
    expect(r.out).toContain(`claude-code: mcpServers.achiote in ${claudeFile()} (written)`);
    expect(r.out).toContain(`${indent(claudeEntryText())}\n`);
    expect(r.out.endsWith(`${RESTART_LINE}\n`)).toBe(true);
    expect(r.err).toBe('');
  });

  it.skipIf(process.platform === 'win32')(
    'first write creates ~/.claude.json at mode 0o600 whatever the umask',
    () => {
      const umask = process.umask(0o000);
      try {
        expect(run(['--client', 'claude-code']).code).toBe(0);
      } finally {
        process.umask(umask);
      }
      expect(fs.statSync(claudeFile()).mode & 0o777).toBe(0o600);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'an existing ~/.claude.json keeps its own mode',
    () => {
      write(claudeFile(), '{"mcpServers":{"other":{"command":"x"}}}\n');
      fs.chmodSync(claudeFile(), 0o644);
      expect(run(['--client', 'claude-code']).code).toBe(0);
      expect(fs.statSync(claudeFile()).mode & 0o777).toBe(0o644);
    },
  );

  it('links ~/.claude/skills/achiote to the package skill directory', () => {
    const r = run(['--client', 'claude-code']);
    expect(fs.lstatSync(claudeLink()).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(claudeLink())).toBe(path.join(pkg, 'skill'));
    expect(r.out).toContain(`skill link ${claudeLink()} -> ${path.join(pkg, 'skill')}\n`);
  });

  it('keeps every unrelated key and replaces an existing achiote entry exactly once', () => {
    const original = `${JSON.stringify(
      {
        numStartups: 7,
        mcpServers: { other: { command: 'npx' }, achiote: { command: 'old', args: ['/old'] } },
        projects: { '/x': { allowedTools: [] } },
      },
      null,
      2,
    )}\n`;
    write(claudeFile(), original);
    const r = run(['--client', 'claude-code']);
    expect(r.code).toBe(0);
    const text = read(claudeFile());
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed.numStartups).toBe(7);
    expect(parsed.projects).toEqual({ '/x': { allowedTools: [] } });
    const servers = parsed.mcpServers as Record<string, unknown>;
    expect(servers.other).toEqual({ command: 'npx' });
    expect(servers.achiote).toEqual({ command: 'node', args: [entry()] });
    expect(Object.keys(servers)).toEqual(['other', 'achiote']);
    expect(text.match(/"achiote": \{/g)).toHaveLength(1);
    expect(read(`${claudeFile()}.achiote.bak`)).toBe(original);
    expect(r.out).toContain(`previous file kept as ${claudeFile()}.achiote.bak`);
  });

  it('re-run is idempotent: same bytes, one backup that still holds the pre-achiote file', () => {
    write(claudeFile(), '{"numStartups": 1}\n');
    expect(run(['--client', 'claude-code']).code).toBe(0);
    const afterFirst = read(claudeFile());
    const r = run(['--client', 'claude-code']);
    expect(r.code).toBe(0);
    expect(read(claudeFile())).toBe(afterFirst);
    expect(r.out).toContain('(already up to date)');
    expect(read(`${claudeFile()}.achiote.bak`)).toBe('{"numStartups": 1}\n');
    expect(fs.lstatSync(claudeLink()).isSymbolicLink()).toBe(true);
  });

  it('keeps the first backup across later runs', () => {
    write(claudeFile(), '{"a": 1}\n');
    run(['--client', 'claude-code']);
    write(claudeFile(), read(claudeFile()).replace('"a": 1', '"a": 2'));
    run(['--client', 'claude-code']);
    expect(read(`${claudeFile()}.achiote.bak`)).toBe('{"a": 1}\n');
    expect((JSON.parse(read(claudeFile())) as { a: number }).a).toBe(2);
  });

  it('treats an empty file as a fresh config and still backs it up', () => {
    write(claudeFile(), '');
    const r = run(['--client', 'claude-code']);
    expect(r.code).toBe(0);
    expect(JSON.parse(read(claudeFile()))).toEqual({
      mcpServers: { achiote: { command: 'node', args: [entry()] } },
    });
    expect(read(`${claudeFile()}.achiote.bak`)).toBe('');
  });

  it('refuses an unparseable ~/.claude.json: prints the block, exit 1, file untouched', () => {
    write(claudeFile(), '{ not json');
    const r = run(['--client', 'claude-code']);
    expect(r.code).toBe(1);
    expect(read(claudeFile())).toBe('{ not json');
    expect(exists(`${claudeFile()}.achiote.bak`)).toBe(false);
    expect(r.err).toContain(`${claudeFile()} is not valid JSON; left untouched`);
    expectRefusalFraming(r);
    expect(r.out).toContain(`${indent(claudeEntryText())}\n`);
    expect(r.out).not.toContain(RESTART_LINE);
  });

  it('refuses a file that holds no JSON object', () => {
    write(claudeFile(), '[1, 2]');
    const r = run(['--client', 'claude-code']);
    expect(r.code).toBe(1);
    expect(read(claudeFile())).toBe('[1, 2]');
    expect(r.err).toContain('does not hold a JSON object; left untouched');
  });

  it('refuses when mcpServers is not an object', () => {
    write(claudeFile(), '{"mcpServers": "x"}');
    const r = run(['--client', 'claude-code']);
    expect(r.code).toBe(1);
    expect(read(claudeFile())).toBe('{"mcpServers": "x"}');
    expect(r.err).toContain('mcpServers in');
    expect(r.err).toContain('is not an object; left untouched');
  });

  it('leaves a real directory at the skill path alone and says so', () => {
    write(path.join(claudeLink(), 'SKILL.md'), 'user copy');
    const r = run(['--client', 'claude-code']);
    expect(r.code).toBe(0);
    expect(fs.lstatSync(claudeLink()).isDirectory()).toBe(true);
    expect(read(path.join(claudeLink(), 'SKILL.md'))).toBe('user copy');
    expect(r.out).toContain(`${claudeLink()} exists and is not a link; left as is`);
  });

  it('copies the skill where symlinks are unsupported and says so', () => {
    const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    const r = run(['--client', 'claude-code'], {
      symlink: () => {
        throw eperm;
      },
    });
    expect(r.code).toBe(0);
    expect(fs.lstatSync(claudeLink()).isDirectory()).toBe(true);
    expect(read(path.join(claudeLink(), 'SKILL.md'))).toContain('name: achiote');
    expect(r.out).toContain(`skill link ${claudeLink()} -> ${path.join(pkg, 'skill')} (copied`);
  });

  it('re-points a stale skill link', () => {
    fs.mkdirSync(path.dirname(claudeLink()), { recursive: true });
    fs.symlinkSync(path.join(home, 'gone'), claudeLink(), 'dir');
    expect(run(['--client', 'claude-code']).code).toBe(0);
    expect(fs.readlinkSync(claudeLink())).toBe(path.join(pkg, 'skill'));
  });
});

describe('achiote install --client codex', () => {
  it('first write: config.toml holds only the [mcp_servers.achiote] table', () => {
    const r = run(['--client', 'codex']);
    expect(r.code).toBe(0);
    expect(read(codexFile())).toBe(codexTableText());
    expect(read(codexFile())).toContain(`args = ["${entry()}"]\n`);
    expect(read(codexFile())).toContain('enabled = true\n');
    expect(read(codexFile())).toContain('startup_timeout_sec = 10\n');
    expect(exists(`${codexFile()}.achiote.bak`)).toBe(false);
    expect(r.out).toContain(`codex: [mcp_servers.achiote] in ${codexFile()} (written)`);
    expect(r.out).toContain(`${indent(codexTable(entry()).join('\n'))}\n`);
    expect(r.out.endsWith(`${RESTART_LINE}\n`)).toBe(true);
  });

  it('links ~/.agents/skills/achiote to the package skill directory', () => {
    const r = run(['--client', 'codex']);
    expect(fs.lstatSync(codexLink()).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(codexLink())).toBe(path.join(pkg, 'skill'));
    expect(r.out).toContain(`skill link ${codexLink()} -> ${path.join(pkg, 'skill')}\n`);
  });

  it('keeps every other line and table, replacing an achiote table in the middle of the file', () => {
    const original = [
      'model = "gpt-5"',
      'approval_policy = "never"',
      '',
      '# my servers',
      '[mcp_servers.achiote]',
      'command = "node"',
      'args = ["/old/dist/index.js"]',
      'enabled = true',
      '',
      '[mcp_servers.other]',
      'command = "npx"',
      'args = ["-y", "other"]',
      '',
      '[profiles.work]',
      'model = "gpt-5-work"',
      '',
    ].join('\n');
    write(codexFile(), original);
    const r = run(['--client', 'codex']);
    expect(r.code).toBe(0);
    const expected = [
      'model = "gpt-5"',
      'approval_policy = "never"',
      '',
      '# my servers',
      '[mcp_servers.other]',
      'command = "npx"',
      'args = ["-y", "other"]',
      '',
      '[profiles.work]',
      'model = "gpt-5-work"',
      '',
      ...codexTable(entry()),
      '',
    ].join('\n');
    expect(read(codexFile())).toBe(expected);
    expect(read(`${codexFile()}.achiote.bak`)).toBe(original);
    expect(r.out).toContain(`previous file kept as ${codexFile()}.achiote.bak`);
  });

  it('replaces an achiote table at the end of the file', () => {
    write(codexFile(), 'model = "gpt-5"\n\n[mcp_servers.achiote]\ncommand = "old"\n');
    expect(run(['--client', 'codex']).code).toBe(0);
    expect(read(codexFile())).toBe(`model = "gpt-5"\n\n${codexTableText()}`);
  });

  it('replaces a header that carries a comment', () => {
    write(codexFile(), '[mcp_servers.achiote] # added by hand\ncommand = "old"\n');
    expect(run(['--client', 'codex']).code).toBe(0);
    expect(read(codexFile())).toBe(codexTableText());
  });

  it('re-run is idempotent: same bytes, one backup, one table', () => {
    write(codexFile(), 'model = "gpt-5"\n');
    run(['--client', 'codex']);
    const afterFirst = read(codexFile());
    const r = run(['--client', 'codex']);
    expect(r.code).toBe(0);
    expect(read(codexFile())).toBe(afterFirst);
    expect(r.out).toContain('(already up to date)');
    expect(read(`${codexFile()}.achiote.bak`)).toBe('model = "gpt-5"\n');
    expect(read(codexFile()).match(/\[mcp_servers\.achiote\]/g)).toHaveLength(1);
  });

  it('leaves a trailing newline-less file well formed', () => {
    write(codexFile(), 'model = "gpt-5"');
    expect(run(['--client', 'codex']).code).toBe(0);
    expect(read(codexFile())).toBe(`model = "gpt-5"\n\n${codexTableText()}`);
  });

  it('escapes a Windows-style path in args', () => {
    const r = run(['--client', 'codex'], { packageRoot: 'C:\\Users\\x\\achiote' });
    expect(r.code).toBe(0);
    expect(read(codexFile())).toContain('args = ["C:\\\\Users\\\\x\\\\achiote/dist/index.js"]');
  });

  it('refuses a dotted-key mcp_servers.achiote definition: exit 1, file untouched', () => {
    const original = 'mcp_servers.achiote.command = "node"\nmcp_servers.achiote.args = ["/old"]\n';
    write(codexFile(), original);
    const r = run(['--client', 'codex']);
    expect(r.code).toBe(1);
    expect(read(codexFile())).toBe(original);
    expect(exists(`${codexFile()}.achiote.bak`)).toBe(false);
    expect(r.err).toContain(
      `${codexFile()} line 1 defines mcp_servers.achiote with a dotted key ` +
        '(mcp_servers.achiote.command = "node"); left untouched',
    );
    expectRefusalFraming(r);
    expect(r.out).toContain(`${indent(codexTable(entry()).join('\n'))}\n`);
    expect(r.out).not.toContain(RESTART_LINE);
  });

  it('refuses a file with multi-line strings: exit 1, file untouched', () => {
    const original = 'instructions = """\n[mcp_servers.achiote]\n"""\n';
    write(codexFile(), original);
    const r = run(['--client', 'codex']);
    expect(r.code).toBe(1);
    expect(read(codexFile())).toBe(original);
    expect(r.err).toContain(
      `${codexFile()} line 1 opens a multi-line string, which this merge does not read; left untouched`,
    );
    expectRefusalFraming(r);
  });

  it('refuses a duplicate [mcp_servers.achiote] table: exit 1, file untouched', () => {
    const original = '[mcp_servers.achiote]\ncommand = "a"\n\n[mcp_servers.achiote]\ncommand = "b"\n';
    write(codexFile(), original);
    const r = run(['--client', 'codex']);
    expect(r.code).toBe(1);
    expect(read(codexFile())).toBe(original);
    expect(r.err).toContain(
      `${codexFile()} lines 1 and 4 each open a [mcp_servers.achiote] table; left untouched`,
    );
    expectRefusalFraming(r);
  });

  // Every way a valid file can already define mcp_servers.achiote without the one header this
  // merge replaces, and the root key that defines mcp_servers itself as one value (with or without
  // an achiote key inside), which no table can be added inside. Appending the table to any of them
  // gives an invalid file (tomllib: "Cannot declare ('mcp_servers', 'achiote') twice"), so each is
  // refused with the file untouched, and the refusal names the line and the form so the user can
  // decide about it.
  it.each([
    [
      'an inline table inside [mcp_servers]',
      '[mcp_servers]\nachiote = { command = "old", args = ["/old"] }\n\n[other]\nx = 1\n',
      'line 2 defines mcp_servers.achiote as an inline table (achiote = { command = "old"',
    ],
    [
      'a dotted key with an inline table',
      'mcp_servers.achiote = { command = "old", args = ["/old"] }\n\n[other]\nx = 1\n',
      'line 1 defines mcp_servers.achiote as an inline table (mcp_servers.achiote = {',
    ],
    [
      'a dotted sub-key inside [mcp_servers]',
      '[mcp_servers]\nachiote.command = "old"\nachiote.args = ["/old"]\n',
      'line 2 defines mcp_servers.achiote with a dotted key (achiote.command = "old")',
    ],
    [
      'a quoted dotted key at the root',
      '"mcp_servers".\'achiote\' = { command = "old", args = ["/old"] }\n',
      `line 1 defines mcp_servers.achiote as an inline table ("mcp_servers".'achiote' = {`,
    ],
    [
      'a root key that defines mcp_servers itself, with an achiote key inside',
      'mcp_servers = { achiote = { command = "old", args = ["/old"] }, other = { command = "x" } }\n',
      'line 1 defines mcp_servers itself as an inline table (mcp_servers = {',
    ],
    [
      'a root key that defines mcp_servers itself, without an achiote key inside',
      'mcp_servers = { other = { command = "x" } }\n\n[other]\nx = 1\n',
      'line 1 defines mcp_servers itself as an inline table (mcp_servers = {',
    ],
  ])('refuses %s: exit 1, file untouched', (_shape, original, diagnosis) => {
    write(codexFile(), original);
    const r = run(['--client', 'codex']);
    expect(r.code).toBe(1);
    expect(read(codexFile())).toBe(original);
    expect(exists(`${codexFile()}.achiote.bak`)).toBe(false);
    expect(r.err).toContain(`${codexFile()} ${diagnosis}`);
    expect(r.err).toContain('; left untouched');
    expectRefusalFraming(r);
    expect(r.out).toContain(`${indent(codexTable(entry()).join('\n'))}\n`);
    expect(r.out).not.toContain(RESTART_LINE);
  });

  it.each([
    ["a single-quoted header", "['mcp_servers'.'achiote']\ncommand = \"old\"\n", "['mcp_servers'.'achiote']"],
    ['an array-of-tables header', '[[mcp_servers.achiote]]\ncommand = "old"\n', '[[mcp_servers.achiote]]'],
  ])('refuses %s: exit 1, file untouched', (_shape, original, header) => {
    write(codexFile(), original);
    const r = run(['--client', 'codex']);
    expect(r.code).toBe(1);
    expect(read(codexFile())).toBe(original);
    expect(exists(`${codexFile()}.achiote.bak`)).toBe(false);
    expect(r.err).toContain(
      `${codexFile()} line 1 declares mcp_servers.achiote with a header this merge does not replace ` +
        `(${header}); left untouched`,
    );
    expectRefusalFraming(r);
    expect(r.out).not.toContain(RESTART_LINE);
  });

  it('keeps a [mcp_servers.achiote.env] sub-table and appends the table after it', () => {
    const original = '[mcp_servers.achiote.env]\nFOO = "1"\n';
    write(codexFile(), original);
    expect(run(['--client', 'codex']).code).toBe(0);
    expect(read(codexFile())).toBe(`${original}\n${codexTableText()}`);
  });

  it.skipIf(process.platform === 'win32')(
    'first write creates config.toml at mode 0o600 whatever the umask',
    () => {
      const umask = process.umask(0o000);
      try {
        expect(run(['--client', 'codex']).code).toBe(0);
      } finally {
        process.umask(umask);
      }
      expect(fs.statSync(codexFile()).mode & 0o777).toBe(0o600);
    },
  );

  it.skipIf(process.platform === 'win32')('an existing config.toml keeps its own mode', () => {
    write(codexFile(), '[mcp_servers.other]\ncommand = "x"\n');
    fs.chmodSync(codexFile(), 0o644);
    expect(run(['--client', 'codex']).code).toBe(0);
    expect(fs.statSync(codexFile()).mode & 0o777).toBe(0o644);
  });
});

describe('achiote install --client codex with CODEX_HOME', () => {
  // Codex reads its config from $CODEX_HOME/config.toml when CODEX_HOME is set, else ~/.codex
  // (https://learn.chatgpt.com/docs/config-file/environment-variables), while its user skills
  // stay at $HOME/.agents/skills (https://developers.openai.com/codex/skills). Proven here with
  // the native loader below: `CODEX_HOME=<dir> codex mcp get achiote` reads <dir>/config.toml.
  const redirected = (): string => path.join(home, 'org-storage', 'codex-home');
  const redirectedFile = (): string => path.join(redirected(), 'config.toml');
  function withCodexHome(value: string | undefined, body: () => void): void {
    const saved = process.env.CODEX_HOME;
    if (value === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = value;
    try {
      body();
    } finally {
      if (saved === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = saved;
    }
  }

  it('writes $CODEX_HOME/config.toml and leaves ~/.codex absent', () => {
    fs.mkdirSync(redirected(), { recursive: true });
    const r = run(['--client', 'codex'], { codexHome: redirected() });
    expect(r.code).toBe(0);
    expect(read(redirectedFile())).toBe(codexTableText());
    expect(exists(path.join(home, '.codex'))).toBe(false);
    expect(r.out).toContain(`codex: [mcp_servers.achiote] in ${redirectedFile()} (written)\n`);
  });

  it('CODEX_HOME from the environment is the root when the caller names none', () => {
    fs.mkdirSync(redirected(), { recursive: true });
    withCodexHome(redirected(), () => {
      expect(run(['--client', 'codex'], { codexHome: undefined }).code).toBe(0);
    });
    expect(exists(redirectedFile())).toBe(true);
    expect(exists(path.join(home, '.codex'))).toBe(false);
  });

  it('the default root stays ~/.codex when CODEX_HOME is unset or empty', () => {
    withCodexHome(undefined, () => {
      expect(run(['--client', 'codex'], { codexHome: undefined }).code).toBe(0);
    });
    expect(exists(codexFile())).toBe(true);
    fs.rmSync(path.join(home, '.codex'), { recursive: true });
    withCodexHome('', () => {
      expect(run(['--client', 'codex'], { codexHome: undefined }).code).toBe(0);
    });
    expect(exists(codexFile())).toBe(true);
    expect(exists(redirectedFile())).toBe(false);
  });

  it('creates a redirected root that does not exist yet, as it does ~/.codex', () => {
    expect(run(['--client', 'codex'], { codexHome: redirected() }).code).toBe(0);
    expect(exists(redirectedFile())).toBe(true);
  });

  it('detects codex by the redirected root, not by a ~/.codex that Codex then no longer reads', () => {
    fs.mkdirSync(path.join(home, '.codex'));
    expect(detectClients(home, path.join(home, '.hermes'), redirected())).toEqual([]);
    fs.mkdirSync(redirected(), { recursive: true });
    expect(detectClients(home, path.join(home, '.hermes'), redirected())).toEqual(['codex']);
  });

  it('without --client: detection uses the redirected root, and names it when nothing is found', () => {
    const found = run([], { answer: '', codexHome: redirected() });
    expect(found.code).toBe(1);
    expect(found.err).toContain(`looked for .claude, .claude.json, ${redirected()}, `);
    fs.mkdirSync(redirected(), { recursive: true });
    const r = run([], { answer: '', codexHome: redirected() });
    expect(r.code).toBe(0);
    expect(r.out).toContain('Install for [all found: codex]? Enter = all\n');
    expect(exists(redirectedFile())).toBe(true);
  });

  it('re-run at the redirected root is idempotent: same bytes, one backup holding the original', () => {
    write(redirectedFile(), '[mcp_servers.other]\ncommand = "x"\n');
    const original = read(redirectedFile());
    expect(run(['--client', 'codex'], { codexHome: redirected() }).code).toBe(0);
    const once = read(redirectedFile());
    const again = run(['--client', 'codex'], { codexHome: redirected() });
    expect(again.code).toBe(0);
    expect(read(redirectedFile())).toBe(once);
    expect(again.out).toContain('already up to date');
    expect(read(`${redirectedFile()}.achiote.bak`)).toBe(original);
  });

  it('the skill link stays at ~/.agents/skills/achiote, the documented user location', () => {
    expect(run(['--client', 'codex'], { codexHome: redirected() }).code).toBe(0);
    expect(fs.lstatSync(codexLink()).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(codexLink())).toBe(path.join(pkg, 'skill'));
    expect(exists(path.join(redirected(), 'skills'))).toBe(false);
  });
});

describe('achiote install writes the settings file safely', () => {
  // These files hold other servers' secrets (tokens in env blocks), so the write is: back up once,
  // replace the file whole, keep its mode, never detach a symlink the user manages.
  it.skipIf(process.platform === 'win32')('a symlinked config.toml is written through the link', () => {
    const kept = path.join(home, 'dotfiles', 'config.toml');
    write(kept, '[mcp_servers.other]\ncommand = "x"\n');
    fs.mkdirSync(path.dirname(codexFile()), { recursive: true });
    fs.symlinkSync(kept, codexFile());
    const r = run(['--client', 'codex']);
    expect(r.code).toBe(0);
    expect(fs.lstatSync(codexFile()).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(codexFile())).toBe(kept);
    expect(read(kept)).toBe(`[mcp_servers.other]\ncommand = "x"\n\n${codexTableText()}`);
    expect(read(`${codexFile()}.achiote.bak`)).toBe('[mcp_servers.other]\ncommand = "x"\n');
    // The backup sits beside the link; no temp file is involved on this path.
    expect(fs.readdirSync(path.dirname(codexFile()))).toEqual(['config.toml', 'config.toml.achiote.bak']);
  });

  it.skipIf(process.platform === 'win32')('a symlinked ~/.claude.json is written through the link', () => {
    const kept = path.join(home, 'dotfiles', 'claude.json');
    write(kept, '{"theme":"dark"}');
    fs.symlinkSync(kept, claudeFile());
    expect(run(['--client', 'claude-code']).code).toBe(0);
    expect(fs.lstatSync(claudeFile()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(read(kept))).toEqual({ theme: 'dark', mcpServers: { achiote: { command: 'node', args: [entry()] } } });
  });

  it.skipIf(process.platform === 'win32')('a regular file is replaced whole: no temp file is left, and the old inode is gone', () => {
    write(codexFile(), '[mcp_servers.other]\ncommand = "x"\n');
    const before = fs.statSync(codexFile()).ino;
    expect(run(['--client', 'codex']).code).toBe(0);
    expect(fs.readdirSync(path.dirname(codexFile()))).toEqual(['config.toml', 'config.toml.achiote.bak']);
    expect(fs.statSync(codexFile()).ino).not.toBe(before);
    expect(read(codexFile())).toBe(`[mcp_servers.other]\ncommand = "x"\n\n${codexTableText()}`);
  });

  it.skipIf(process.platform === 'win32')('the backup keeps the original mode; the file keeps its mode past a stricter umask', () => {
    write(codexFile(), '[mcp_servers.other]\ncommand = "x"\n');
    fs.chmodSync(codexFile(), 0o640);
    const umask = process.umask(0o077);
    try {
      expect(run(['--client', 'codex']).code).toBe(0);
    } finally {
      process.umask(umask);
    }
    expect(mode(codexFile())).toBe(0o640);
    expect(mode(`${codexFile()}.achiote.bak`)).toBe(0o640);
  });

  it('a file that does not read back as the entry fails the run, and the backup is named', () => {
    write(codexFile(), '[mcp_servers.other]\ncommand = "x"\n');
    const r = run(['--client', 'codex'], { read: () => 'something else' });
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      `${codexFile()} was written but does not read back as the achiote entry; ` +
        `the previous file is at ${codexFile()}.achiote.bak`,
    );
    expect(r.out).not.toContain(RESTART_LINE);
    expect(read(`${codexFile()}.achiote.bak`)).toBe('[mcp_servers.other]\ncommand = "x"\n');
  });

  it('the merge reads the old file and the readback reads the new one; an unchanged run never sees a new file', () => {
    const seen: number[] = [];
    const recording =
      (): InstallIo['read'] =>
      (file) => {
        seen.push(fs.statSync(file).ino);
        return fs.readFileSync(file, 'utf8');
      };
    write(codexFile(), '[mcp_servers.other]\ncommand = "x"\n');
    const oldIno = fs.statSync(codexFile()).ino;
    expect(run(['--client', 'codex'], { read: recording() }).code).toBe(0);
    const newIno = fs.statSync(codexFile()).ino;
    expect(newIno).not.toBe(oldIno);
    expect(seen[0]).toBe(oldIno);
    expect(seen[seen.length - 1]).toBe(newIno);
    expect(read(codexFile())).toBe(`[mcp_servers.other]\ncommand = "x"\n\n${codexTableText()}`);

    seen.length = 0;
    const again = run(['--client', 'codex'], { read: recording() });
    expect(again.code).toBe(0);
    expect(again.out).toContain('already up to date');
    expect(seen.every((ino) => ino === newIno)).toBe(true);
  });
});

describe('the readback predicates', () => {
  it('codexTomlHoldsEntry: true only for a file whose only achiote definition is the canonical table', () => {
    const holds = (text: string): boolean => codexTomlHoldsEntry('config.toml', text, entry());
    expect(holds(codexTableText())).toBe(true);
    expect(holds(`[other]\nx = 1\n\n${codexTableText()}`)).toBe(true);
    expect(holds('')).toBe(false);
    expect(holds('mcp_servers.achiote.command = "x"\n')).toBe(false);
    expect(holds('[mcp_servers.achiote]\ncommand = "other"\n')).toBe(false);
    expect(holds(codexTable(entry('/other/pkg/index.js')).join('\n') + '\n')).toBe(false);
  });

  it('claudeJsonHoldsEntry: true only when mcpServers.achiote is exactly the entry', () => {
    expect(claudeJsonHoldsEntry(`{"a":1,"mcpServers":{"achiote":${claudeEntryText()}}}\n`, entry())).toBe(true);
    expect(claudeJsonHoldsEntry('{}', entry())).toBe(false);
    expect(claudeJsonHoldsEntry('{ not json', entry())).toBe(false);
    expect(claudeJsonHoldsEntry('{"mcpServers":{"achiote":{"command":"old"}}}', entry())).toBe(false);
    expect(claudeJsonHoldsEntry('{"mcpServers":{"achiote":{"command":"node","args":["/other"]}}}', entry())).toBe(false);
  });
});

// The native Codex loader, where codex is installed: `codex mcp get|list` reads what install wrote
// from the redirected CODEX_HOME. A config read only — no model call, no auth, no write to the
// personal ~/.codex (its config.toml is compared before and after).
const codexOnPath = spawnSync('codex', ['--version'], { encoding: 'utf8' });
const codexVersion = (codexOnPath.stdout ?? '').trim();
describe.skipIf(codexOnPath.error !== undefined || codexOnPath.status !== 0)(
  `native Codex loader: ${codexVersion}`,
  () => {
    it('codex mcp get achiote reads the entry install wrote under CODEX_HOME; other servers survive', () => {
      const root = path.join(home, 'org-storage', 'codex-home');
      write(path.join(root, 'config.toml'), '[mcp_servers.other]\ncommand = "x"\n');
      const personal = path.join(os.homedir(), '.codex', 'config.toml');
      const before = exists(personal) ? fs.statSync(personal) : null;
      expect(run(['--client', 'codex'], { codexHome: root }).code).toBe(0);

      const env = { ...process.env, CODEX_HOME: root };
      const get = spawnSync('codex', ['mcp', 'get', 'achiote'], { encoding: 'utf8', env, cwd: home, timeout: 60_000 });
      expect(get.status).toBe(0);
      expect(get.stdout).toContain('command: node');
      expect(get.stdout).toContain(`args: ${entry()}`);
      expect(get.stdout).toContain('enabled: true');
      const list = spawnSync('codex', ['mcp', 'list'], { encoding: 'utf8', env, cwd: home, timeout: 60_000 });
      expect(list.status).toBe(0);
      expect(list.stdout).toMatch(/^achiote\s+node\s/m);
      expect(list.stdout).toMatch(/^other\s/m);

      if (before) {
        const after = fs.statSync(personal);
        expect([after.size, after.mtimeMs, after.mode]).toEqual([before.size, before.mtimeMs, before.mode]);
      }
      expect(exists(path.join(home, '.codex'))).toBe(false);
    });
  },
);

describe('achiote install without --client', () => {
  function bothClients(): void {
    fs.mkdirSync(path.join(home, '.claude'));
    fs.mkdirSync(path.join(home, '.codex'));
  }

  it('asks once with the found clients; Enter = all writes both', () => {
    bothClients();
    const r = run([], { answer: '' });
    expect(r.code).toBe(0);
    expect(r.out.startsWith('Install for [all found: claude-code, codex]? Enter = all\n')).toBe(true);
    expect(exists(claudeFile())).toBe(true);
    expect(exists(codexFile())).toBe(true);
    expect(r.out.endsWith(`${RESTART_LINE}\n`)).toBe(true);
  });

  it('detects a client from its settings file alone', () => {
    write(claudeFile(), '{}');
    expect(detectClients(home, path.join(home, '.hermes'), path.join(home, '.codex'))).toEqual(['claude-code']);
  });

  it('detects hermes by its home directory', () => {
    bothClients();
    fs.mkdirSync(path.join(home, '.hermes'));
    expect(detectClients(home, path.join(home, '.hermes'), path.join(home, '.codex'))).toEqual([
      'claude-code',
      'codex',
      'hermes',
    ]);
  });

  it('a typed subset installs only that client', () => {
    bothClients();
    const r = run([], { answer: 'codex' });
    expect(r.code).toBe(0);
    expect(exists(codexFile())).toBe(true);
    expect(exists(claudeFile())).toBe(false);
  });

  it('a typed list with commas is accepted', () => {
    bothClients();
    const r = run([], { answer: 'codex, claude-code' });
    expect(r.code).toBe(0);
    expect(exists(codexFile())).toBe(true);
    expect(exists(claudeFile())).toBe(true);
  });

  it('an unknown typed name is a usage error (exit 2) and nothing is written', () => {
    bothClients();
    const r = run([], { answer: 'cursor' });
    expect(r.code).toBe(2);
    expect(r.err).toBe('Unknown client "cursor". Found here: claude-code, codex.\n');
    expect(exists(claudeFile())).toBe(false);
    expect(exists(codexFile())).toBe(false);
  });

  it('no client found: exit 1 and nothing written', () => {
    const r = run([], { answer: '' });
    expect(r.code).toBe(1);
    expect(r.err).toContain('No supported client found under ' + home);
    expect(r.err).toContain('--client claude-code | codex | hermes');
    expect(exists(claudeFile())).toBe(false);
    expect(exists(codexFile())).toBe(false);
  });

  it('not a terminal: takes the default and says so', () => {
    bothClients();
    const r = run([], { isTTY: false });
    expect(r.code).toBe(0);
    expect(r.out).toContain('Not a terminal: taking the default, all found (claude-code, codex).\n');
    expect(exists(claudeFile())).toBe(true);
    expect(exists(codexFile())).toBe(true);
  });
});

describe('achiote install --client hermes', () => {
  it('prints the README line and runs it', () => {
    const calls: string[][] = [];
    const r = run(['--client', 'hermes'], {
      spawn: (command, args) => {
        calls.push([command, ...args]);
        return { status: 0 };
      },
    });
    expect(r.code).toBe(0);
    expect(calls).toEqual([['hermes', ...HERMES_INSTALL_ARGS]]);
    expect(HERMES_INSTALL_LINE).toBe(
      'hermes plugins install KyaniteLabs/Achiote#plugins/achiote',
    );
    expect(r.out).toBe(`hermes: ${HERMES_INSTALL_LINE}\n`);
    expect(exists(claudeFile())).toBe(false);
    expect(exists(codexFile())).toBe(false);
  });

  it('hermes missing on PATH: exit 1, the line still printed', () => {
    const r = run(['--client', 'hermes'], {
      spawn: () => ({ status: null, error: new Error('spawn hermes ENOENT') }),
    });
    expect(r.code).toBe(1);
    expect(r.out).toBe(`hermes: ${HERMES_INSTALL_LINE}\n`);
    expect(r.err).toBe(
      'hermes: could not run hermes (spawn hermes ENOENT); run the line above yourself\n',
    );
  });

  it('hermes failing: exit 1', () => {
    const r = run(['--client', 'hermes'], { spawn: () => ({ status: 3 }) });
    expect(r.code).toBe(1);
    expect(r.err).toBe('hermes: hermes exited with status 3; run the line above yourself\n');
  });

  it('all found including hermes: each client runs, one failure fails the run with the others done', () => {
    fs.mkdirSync(path.join(home, '.codex'));
    fs.mkdirSync(path.join(home, '.hermes'));
    const r = run([], {
      answer: '',
      spawn: () => ({ status: 1 }),
    });
    expect(r.code).toBe(1);
    expect(exists(codexFile())).toBe(true);
    expect(r.err).toContain('hermes exited with status 1');
  });
});

describe('achiote install argument handling', () => {
  it('--client without a name: exit 2', () => {
    const r = run(['--client']);
    expect(r.code).toBe(2);
    expect(r.err).toBe('--client needs a name: claude-code | codex | hermes.\n');
  });

  it('--client=<name> is accepted', () => {
    expect(run(['--client=codex']).code).toBe(0);
    expect(exists(codexFile())).toBe(true);
  });

  it('unknown client: exit 2 and nothing written', () => {
    const r = run(['--client', 'cursor']);
    expect(r.code).toBe(2);
    expect(r.err).toBe('Unknown client "cursor". Supported: claude-code, codex, hermes.\n');
    expect(exists(claudeFile())).toBe(false);
    expect(exists(codexFile())).toBe(false);
  });

  it('unknown option: exit 2 and nothing written', () => {
    const r = run(['--client', 'codex', '--force']);
    expect(r.code).toBe(2);
    expect(r.err.startsWith('Unknown option: --force\n\n')).toBe(true);
    expect(exists(codexFile())).toBe(false);
  });

  it('--help: exit 0 and names the three clients', () => {
    const r = run(['--help']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('achiote install --client <name>    claude-code | codex | hermes; asks nothing');
    expect(r.out).toContain('hermes        runs: ' + HERMES_INSTALL_LINE);
    expect(exists(codexFile())).toBe(false);
  });

  it('from the npx cache: prints the stable-path note before writing', () => {
    const npxRoot = path.join(home, '_npx', 'abc123', 'node_modules', 'achiote');
    const r = run(['--client', 'codex'], { packageRoot: npxRoot });
    expect(r.code).toBe(0);
    expect(r.out.startsWith('note: this package runs from the npx cache')).toBe(true);
    expect(r.out).toContain('npm install -g achiote, then achiote install again.\n');
    expect(read(codexFile())).toContain(`args = ["${entry(npxRoot)}"]`);
  });

  it('hermes from the npx cache prints no note', () => {
    const r = run(['--client', 'hermes'], {
      packageRoot: path.join(home, '_npx', 'abc123', 'node_modules', 'achiote'),
      spawn: hermesSpawnOk,
    });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('npx cache');
  });
});

describe('mergeClaudeJson', () => {
  it('keeps key order and writes the whole file as two-space JSON with a final newline', () => {
    expect(mergeClaudeJson('f', '{"b": 1, "a": {"c": [1, 2]}}\n', '/e')).toBe(
      [
        '{',
        '  "b": 1,',
        '  "a": {',
        '    "c": [',
        '      1,',
        '      2',
        '    ]',
        '  },',
        '  "mcpServers": {',
        '    "achiote": {',
        '      "command": "node",',
        '      "args": [',
        '        "/e"',
        '      ]',
        '    }',
        '  }',
        '}',
        '',
      ].join('\n'),
    );
  });
});

describe('mergeCodexToml', () => {
  it('removes a mid-file table and keeps one blank line between what remains', () => {
    const text = 'a = 1\n\n[mcp_servers.achiote]\ncommand = "old"\n\n[t]\nb = 2\n';
    expect(mergeCodexToml('f', text, '/e')).toBe(
      `a = 1\n\n[t]\nb = 2\n\n${codexTable('/e').join('\n')}\n`,
    );
  });

  it('an empty file gets only the table', () => {
    expect(mergeCodexToml('f', '', '/e')).toBe(`${codexTable('/e').join('\n')}\n`);
  });

  it('matches quoted keys in the header', () => {
    const text = '["mcp_servers"."achiote"]\ncommand = "old"\n';
    expect(mergeCodexToml('f', text, '/e')).toBe(`${codexTable('/e').join('\n')}\n`);
  });
});

describe('tomlString', () => {
  it('escapes quotes, backslashes and control characters', () => {
    expect(tomlString('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(tomlString('a\tb')).toBe('"a\\u0009b"');
  });
});
