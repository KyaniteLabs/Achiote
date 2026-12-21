/**
 * `achiote install` (src/cli-install.ts). Pins the acceptance of card t_9a4a66db: one command
 * writes the MCP settings and links the skill, so neither hand path (pasting JSON, building a
 * config.toml path) is left to the user. Every test runs against a temp HOME and a temp package
 * root:
 *   - first write, re-run idempotence (no duplicate entry), unrelated keys and tables preserved,
 *     the once-only backup, the unparseable-file refusal, and the skill link target, per client;
 *   - the one-line ask without `--client` (Enter = all found), the usage errors, the Hermes line;
 *   - exit codes: 0 set up, 1 refused or failed, 2 usage.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HERMES_INSTALL_ARGS,
  HERMES_INSTALL_LINE,
  RESTART_LINE,
  type InstallIo,
  codexTable,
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
    expect(r.out).toContain('Add this block yourself:\n');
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
    expect(r.err).toContain('defines mcp_servers.achiote with dotted keys; left untouched');
    expect(r.out).toContain('Add this block yourself:\n');
    expect(r.out).toContain(`${indent(codexTable(entry()).join('\n'))}\n`);
    expect(r.out).not.toContain(RESTART_LINE);
  });

  it('refuses a file with multi-line strings: exit 1, file untouched', () => {
    const original = 'instructions = """\n[mcp_servers.achiote]\n"""\n';
    write(codexFile(), original);
    const r = run(['--client', 'codex']);
    expect(r.code).toBe(1);
    expect(read(codexFile())).toBe(original);
    expect(r.err).toContain('uses multi-line strings, which this merge does not read');
  });

  it('refuses a duplicate [mcp_servers.achiote] table: exit 1, file untouched', () => {
    const original = '[mcp_servers.achiote]\ncommand = "a"\n\n[mcp_servers.achiote]\ncommand = "b"\n';
    write(codexFile(), original);
    const r = run(['--client', 'codex']);
    expect(r.code).toBe(1);
    expect(read(codexFile())).toBe(original);
    expect(r.err).toContain('holds more than one [mcp_servers.achiote] table; left untouched');
  });
});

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
    expect(detectClients(home, path.join(home, '.hermes'))).toEqual(['claude-code']);
  });

  it('detects hermes by its home directory', () => {
    bothClients();
    fs.mkdirSync(path.join(home, '.hermes'));
    expect(detectClients(home, path.join(home, '.hermes'))).toEqual(['claude-code', 'codex', 'hermes']);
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
