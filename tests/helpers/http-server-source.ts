import fs from 'node:fs';
import path from 'node:path';

/**
 * The full HTTP surface source: the entry module plus every route module under src/http/ (card
 * t_81c865bb, L4#13). Source-level guardrail assertions read this, so they keep holding wherever a
 * route or handler lives.
 */
function joinFiles(entry: string, routeDir: string, ext: '.ts' | '.js'): string {
  const routes = fs.existsSync(routeDir)
    ? fs.readdirSync(routeDir).filter((name) => name.endsWith(ext)).sort().map((name) => path.join(routeDir, name))
    : [];
  return [entry, ...routes].map((file) => fs.readFileSync(file, 'utf8')).join('\n');
}

export function httpServerSource(): string {
  return joinFiles('src/http-server.ts', 'src/http', '.ts');
}

/** The compiled surface (dist/http-server.js + dist/http/*.js), or null when dist/ has not been built. */
export function compiledHttpServerSource(): string | null {
  if (!fs.existsSync('dist/http-server.js')) return null;
  return joinFiles('dist/http-server.js', 'dist/http', '.js');
}
