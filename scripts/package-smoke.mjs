#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { assertPackageSurfaceFiles, PACKAGE_SURFACE } from './lib/package-surface.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
async function loadExpectedTools() {
  const registry = await import(pathToFileURL(path.join(repoRoot, 'dist', 'tools', 'tool-registry.js')).href);
  const reconstruct = await import(pathToFileURL(path.join(repoRoot, 'dist', 'core', 'reconstruct-tool.js')).href);
  // The server registers the 18 granular registry tools plus the single-call reconstruction tool.
  return [...registry.toolNames, reconstruct.RECONSTRUCT_TOOL_NAME].sort();
}

function run(command, args, options = {}) {
  const printable = [command, ...args].join(' ');
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      npm_config_audit: 'false',
      npm_config_fund: 'false',
    },
    ...options,
  });

  if (result.error) {
    throw new Error(`${printable} failed to start: ${result.error.message}`);
  }

  if (result.status !== 0) {
    throw new Error(
      `${printable} exited with ${result.status}\n\nstdout:\n${result.stdout ?? ''}\n\nstderr:\n${result.stderr ?? ''}`,
    );
  }

  return result;
}

function parsePackJson(stdout) {
  const trimmed = stdout.trim();
  const jsonMatch = trimmed.match(/(\[\s*\{[\s\S]*\}\s*\])\s*$/);
  if (!jsonMatch) {
    throw new Error(`Unable to parse npm pack --json output:\n${stdout}`);
  }

  const parsed = JSON.parse(jsonMatch[1]);
  if (!Array.isArray(parsed) || parsed.length !== 1 || typeof parsed[0]?.filename !== 'string') {
    throw new Error(`Unexpected npm pack --json shape:\n${JSON.stringify(parsed, null, 2)}`);
  }

  return parsed[0];
}

function installedBinPath(installDir) {
  const suffix = process.platform === 'win32' ? '.cmd' : '';
  return path.join(installDir, 'node_modules', '.bin', `achiote${suffix}`);
}

async function withTimeout(promise, ms, label) {
  let timeout;
  const timeoutPromise = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timeout);
  }
}

function waitForServer(child, port) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => reject(new Error(`Packaged HTTP server startup timed out on port ${port}${stderr ? `\n\nstderr:\n${stderr}` : ''}`)), 10_000);
    child.stdout?.on('data', (chunk) => {
      stdout += Buffer.from(chunk).toString('utf8');
      if (stdout.includes(`localhost:${port}`)) {
        clearTimeout(timeout);
        resolve();
      }
    });
    child.stderr?.on('data', (chunk) => { stderr += Buffer.from(chunk).toString('utf8'); });
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('exit', (code) => {
      if (code !== null && code !== 0) {
        clearTimeout(timeout);
        reject(new Error(`Packaged HTTP server exited early with ${code}${stderr ? `\n\nstderr:\n${stderr}` : ''}`));
      }
    });
  });
}

function assertPackagedHelperScripts(installDir, tempRoot) {
  const packageRoot = path.join(installDir, 'node_modules', 'achiote');
  const keygenPath = path.join(packageRoot, 'scripts', 'generate-api-key.mjs');
  const dockerSmokePath = path.join(packageRoot, 'scripts', 'docker-smoke.mjs');
  const liveAskPath = path.join(packageRoot, 'scripts', 'live-ask-smoke.mjs');
  const referenceSeedOperatorPath = path.join(packageRoot, 'scripts', 'reference-seed-operator.mjs');
  const bundledFixtureCount = JSON.parse(fs.readFileSync(path.join(packageRoot, 'src', 'data', 'reference-pantry-fixtures.json'), 'utf8')).fixtures.length;
  if (!fs.existsSync(keygenPath)) throw new Error(`Packaged keygen helper missing at ${keygenPath}`);
  if (!fs.existsSync(dockerSmokePath)) throw new Error(`Packaged docker smoke helper missing at ${dockerSmokePath}`);
  if (!fs.existsSync(liveAskPath)) throw new Error(`Packaged live ask smoke helper missing at ${liveAskPath}`);
  if (!fs.existsSync(referenceSeedOperatorPath)) throw new Error(`Packaged reference seed operator helper missing at ${referenceSeedOperatorPath}`);

  const keygen = spawnSync(process.execPath, [keygenPath, '--tier', 'free', '--name', 'package-smoke'], { encoding: 'utf8' });
  if (keygen.status !== 0) {
    throw new Error(`Packaged keygen helper failed\nstdout:\n${keygen.stdout}\nstderr:\n${keygen.stderr}`);
  }
  const parsed = JSON.parse(keygen.stdout);
  if (!/^ach_[0-9a-f]{48}$/.test(parsed.key) || parsed.envRecord?.tier !== 'free' || parsed.envRecord?.name !== 'package-smoke') {
    throw new Error(`Packaged keygen helper returned unexpected record: ${keygen.stdout}`);
  }
  if (!/^ak_[0-9a-f]{16}$/.test(parsed.envRecord.keyId) || !/^sha256:[0-9a-f]{64}$/.test(parsed.envRecord.keyHash) || 'key' in parsed.envRecord) {
    throw new Error(`Packaged keygen helper returned unsafe envRecord: ${keygen.stdout}`);
  }

  const referenceReport = spawnSync(process.execPath, [referenceSeedOperatorPath, '--limit', '1'], { encoding: 'utf8' });
  if (referenceReport.status !== 0) {
    throw new Error(`Packaged reference seed operator helper failed\nstdout:\n${referenceReport.stdout}\nstderr:\n${referenceReport.stderr}`);
  }
  const report = JSON.parse(referenceReport.stdout);
  if (!report.coverage?.axes?.foodForms || !Array.isArray(report.cacheWarmingTasks)) {
    throw new Error(`Packaged reference seed operator returned unexpected report: ${referenceReport.stdout}`);
  }

  const bundledCachePath = path.join(tempRoot, 'packaged-reference-pantry.db');
  const bundledWrite = spawnSync(process.execPath, [
    referenceSeedOperatorPath,
    '--fixture',
    'bundled',
    '--cache-path',
    bundledCachePath,
  ], { encoding: 'utf8' });
  if (bundledWrite.status !== 0) {
    throw new Error(`Packaged bundled reference pantry write failed\nstdout:\n${bundledWrite.stdout}\nstderr:\n${bundledWrite.stderr}`);
  }
  const bundledWriteResult = JSON.parse(bundledWrite.stdout);
  if (bundledWriteResult.stored !== bundledFixtureCount) {
    throw new Error(`Packaged bundled reference pantry write returned unexpected result: ${bundledWrite.stdout}`);
  }
}

async function assertPackagedHttpServerStarts(installDir, tempRoot) {
  const port = 39000 + Math.floor(Math.random() * 20000);
  const serverPath = path.join(installDir, 'node_modules', 'achiote', 'dist', 'http-server.js');
  const child = spawn(process.execPath, [serverPath], {
    cwd: installDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port),
      ACHIOTE_AUTH_ENABLED: 'false',
      ACHIOTE_CACHE_PATH: path.join(tempRoot, 'http-cache', 'culture-cache.db'),
      ACHIOTE_RATE_LIMIT_DB: path.join(tempRoot, 'http-rate-limit.db'),
      ACHIOTE_EVENTS_ADMIN_TOKEN: '',
      ANTHROPIC_API_KEY: 'package-smoke-placeholder',
    },
  });

  try {
    await withTimeout(waitForServer(child, port), 12_000, 'packaged HTTP startup');
    for (const pathPart of ['/health', '/about', '/about/', '/pricing', '/roadmap', '/changelog', '/status', '/blog', '/receipt', '/receipt.js', '/privacy', '/privacy/', '/terms', '/support', '/safety', '/ai-search', '/ai-search/', '/compare', '/compare/', '/meaning', '/meaning/', '/site.css', '/research-app.js', '/site-telemetry.js', '/llms.txt', '/sitemap.xml', '/robots.txt']) {
      const res = await withTimeout(fetch(`http://127.0.0.1:${port}${pathPart}`), 5_000, `GET ${pathPart}`);
      if (!res.ok) throw new Error(`GET ${pathPart} returned ${res.status}`);
      if (pathPart !== '/health' && !res.headers.get('x-content-type-options')) {
        throw new Error(`GET ${pathPart} did not return static security headers`);
      }
    }

    // Preserve the native retired-page redirects without following to canonical-only pages.
    for (const pathPart of ['/week6', '/week6/']) {
      const res = await withTimeout(fetch(`http://127.0.0.1:${port}${pathPart}`, { redirect: 'manual' }), 5_000, `GET ${pathPart}`);
      if (res.status !== 301 || res.headers.get('location') !== '/how-it-works') {
        throw new Error(`GET ${pathPart} did not preserve its canonical redirect`);
      }
    }

    // These canonical-only assets must remain absent from the curated mirror.
    for (const pathPart of ['/how-it-works', '/how-it-works/', '/for-professionals', '/for-professionals/', '/analytics.js']) {
      const res = await withTimeout(fetch(`http://127.0.0.1:${port}${pathPart}`), 5_000, `GET ${pathPart}`);
      if (res.status !== 404) throw new Error(`GET ${pathPart} returned ${res.status}; expected curated-mirror 404`);
    }

    const privateEvents = await withTimeout(fetch(`http://127.0.0.1:${port}/events`), 5_000, 'GET /events');
    if (privateEvents.status !== 404) throw new Error(`GET /events returned ${privateEvents.status}; expected private 404`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await withTimeout(exited, 5_000, 'packaged HTTP shutdown');
    }
  }
}

async function assertPackagedCliListsTools(installDir, tempRoot, expectedTools) {
  const cliPath = installedBinPath(installDir);
  if (!fs.existsSync(cliPath)) {
    throw new Error(`Installed CLI bin was not found at ${cliPath}`);
  }

  const transport = new StdioClientTransport({
    command: cliPath,
    cwd: installDir,
    stderr: 'pipe',
    env: {
      ...process.env,
      ACHIOTE_CACHE_PATH: path.join(tempRoot, 'cache', 'culture-cache.db'),
      XDG_CACHE_HOME: path.join(tempRoot, 'xdg-cache'),
    },
  });
  const stderrChunks = [];
  transport.stderr?.on('data', (chunk) => stderrChunks.push(Buffer.from(chunk).toString('utf8')));

  const client = new Client({ name: 'achiote-package-smoke', version: '0.0.0' });

  try {
    await withTimeout(client.connect(transport), 10_000, 'MCP client connection');
    const { tools } = await withTimeout(client.listTools(), 10_000, 'MCP tools/list');
    const toolNames = tools.map((tool) => tool.name).sort();

    if (JSON.stringify(toolNames) !== JSON.stringify(expectedTools)) {
      throw new Error(
        `Packaged CLI returned unexpected tools.\nExpected: ${expectedTools.join(', ')}\nReceived: ${toolNames.join(', ')}`,
      );
    }
    const search = tools.find((tool) => tool.name === 'search_web');
    if (search?.annotations?.openWorldHint !== true) {
      throw new Error(`Packaged search_web must advertise openWorldHint: true, got ${JSON.stringify(search?.annotations ?? null)}`);
    }
  } catch (error) {
    const stderr = stderrChunks.join('').trim();
    const suffix = stderr ? `\n\nCLI stderr:\n${stderr}` : '';
    throw new Error(`${error instanceof Error ? error.message : String(error)}${suffix}`);
  } finally {
    await withTimeout(client.close(), 5_000, 'MCP client close');
  }
}

function assertPackagedInstallWritesCodexHome(installDir, tempRoot) {
  const cliPath = installedBinPath(installDir);
  const home = path.join(tempRoot, 'install-home');
  const codexHome = path.join(tempRoot, 'codex-home');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  // A temp HOME and a redirected CODEX_HOME: the installed CLI must write where Codex reads.
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome };
  delete env.HERMES_HOME;
  const options = { cwd: installDir, env };

  const first = run(cliPath, ['install', '--client', 'codex'], options);
  const file = path.join(codexHome, 'config.toml');
  const packageEntry = path.join(installDir, 'node_modules', 'achiote', 'dist', 'index.js');
  const text = fs.readFileSync(file, 'utf8');
  if (text !== `[mcp_servers.achiote]\ncommand = "node"\nargs = [${JSON.stringify(packageEntry)}]\nenabled = true\nstartup_timeout_sec = 10\n`) {
    throw new Error(`Packaged install wrote unexpected config.toml under CODEX_HOME:\n${text}`);
  }
  if (fs.existsSync(path.join(home, '.codex'))) {
    throw new Error('Packaged install wrote ~/.codex although CODEX_HOME was set');
  }
  if (!first.stdout.includes(`[mcp_servers.achiote] in ${file} (written)`)) {
    throw new Error(`Packaged install did not name the written file:\n${first.stdout}`);
  }

  const again = run(cliPath, ['install', '--client', 'codex'], options);
  if (fs.readFileSync(file, 'utf8') !== text) {
    throw new Error('Second packaged install changed config.toml');
  }
  if (!again.stdout.includes('already up to date')) {
    throw new Error(`Second packaged install did not report the file up to date:\n${again.stdout}`);
  }
  const link = path.join(home, '.agents', 'skills', 'achiote');
  if (!fs.lstatSync(link).isSymbolicLink() || fs.readlinkSync(link) !== path.join(installDir, 'node_modules', 'achiote', 'skill')) {
    throw new Error(`Packaged install skill link is not the package skill directory: ${link}`);
  }
}

async function main() {
  const smokeRoot = path.join(os.tmpdir(), 'achiote-package-smoke');
  fs.mkdirSync(smokeRoot, { recursive: true });
  const tempRoot = fs.mkdtempSync(path.join(smokeRoot, 'run-'));
  const installDir = path.join(tempRoot, 'install');

  try {
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, 'package.json'), '{"private":true,"type":"module"}\n');
    // npm >= 11.19: allow-scripts must be project-scoped for installs (a user-level
    // ~/.npmrc value hard-errors EALLOWSCRIPTS here); declare the tarball's script-bearing deps.
    fs.writeFileSync(path.join(installDir, '.npmrc'), 'allow-scripts=better-sqlite3,fsevents\n');

    console.log(`Packing achiote into ${tempRoot}`);
    const packResult = run(npmCommand, ['pack', '--json', '--pack-destination', tempRoot]);
    const pack = parsePackJson(packResult.stdout ?? '');
    const packageSurface = assertPackageSurfaceFiles((pack.files ?? []).map((file) => file.path));
    if (packageSurface.missing.length > 0 || packageSurface.forbidden.length > 0) {
      throw new Error(`Package surface mismatch\nMissing: ${packageSurface.missing.join(', ') || 'none'}\nForbidden: ${packageSurface.forbidden.join(', ') || 'none'}`);
    }
    const tarballPath = path.isAbsolute(pack.filename) ? pack.filename : path.join(tempRoot, pack.filename);

    if (!fs.existsSync(tarballPath)) {
      throw new Error(`npm pack reported ${tarballPath}, but the tarball does not exist`);
    }

    console.log(`Installing ${path.basename(tarballPath)} into ${installDir}`);
    run(npmCommand, ['install', '--no-audit', '--no-fund', '--package-lock=false', '--no-save', tarballPath], {
      cwd: installDir,
    });

    const expectedTools = await loadExpectedTools();

    console.log('Checking packaged CLI MCP tools/list response');
    await assertPackagedCliListsTools(installDir, tempRoot, expectedTools);

    console.log('Checking packaged helper scripts');
    assertPackagedHelperScripts(installDir, tempRoot);

    console.log('Checking packaged achiote install writes $CODEX_HOME/config.toml');
    assertPackagedInstallWritesCodexHome(installDir, tempRoot);

    console.log(`Checking packaged HTTP server health, trust, and ${PACKAGE_SURFACE.productAppAssets.length} product app assets`);
    await assertPackagedHttpServerStarts(installDir, tempRoot);

    console.log(`Package smoke passed: installed tarball CLI listed ${expectedTools.length} MCP tools and HTTP smoke responded.`);
  } finally {
    if (process.env.ACHIOTE_KEEP_PACKAGE_SMOKE !== '1') {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } else {
      console.log(`Preserved smoke temp directory: ${tempRoot}`);
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
