// Static landing pages, cache headers and the OpenAPI contract. Moved verbatim from http-server.ts
// (card t_81c865bb, L4#13). The directory roots are injected because they depend on the entry module's
// location (dist/, not dist/http/).
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve, sep } from 'node:path';
import { sendJson } from './respond.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

// Cache-Control by asset class so Cloudflare can serve edge copies of the static site.
// Immutable assets (fonts, images) carry content-hashing-equivalent stability; CSS/JS are
// always requested with `?v=` cache-busters so a one-day TTL is safe; HTML pages get a short
// browser TTL but a long shared (CDN) TTL so edge copies stay warm while updates ship quickly.
const CACHE_IMMUTABLE = 'public, max-age=31536000, immutable';
const CACHE_VERSIONED = 'public, max-age=86400';
const CACHE_HTML = 'public, max-age=300, s-maxage=86400';
const IMMUTABLE_EXTS = new Set(['.woff2', '.woff', '.jpg', '.jpeg', '.png', '.webp', '.svg', '.ico']);
const VERSIONED_EXTS = new Set(['.css', '.js']);

// Text/config surfaces (llms.txt, robots.txt, sitemap.xml, manifest) are crawl-facing and change
// occasionally; short browser TTL + long shared TTL keeps them edge-cached but quick to refresh.
const SHORT_TTL_EXTS = new Set(['.html', '.txt', '.xml', '.json', '.webmanifest', '.md']);

function cacheControlForExt(ext: string): string | undefined {
  if (IMMUTABLE_EXTS.has(ext)) return CACHE_IMMUTABLE;
  if (VERSIONED_EXTS.has(ext)) return CACHE_VERSIONED;
  if (SHORT_TTL_EXTS.has(ext)) return CACHE_HTML;
  return undefined;
}

export function createStaticHandlers(dirs: { staticDir: string; docsDir: string }): {
  serveStatic(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  serveOpenApiSpec(req: IncomingMessage, res: ServerResponse, format: 'json' | 'yaml'): Promise<void>;
} {
  const { staticDir, docsDir } = dirs;
  async function serveStatic(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const rawPath = req.url?.split('?')[0] ?? '/';
    const raw = rawPath === '/' ? '/' : rawPath.replace(/\/$/, '');
    // Redirect retired paths so old inbound links don't 404.
    // - /week6: the former competition "proof" page is now "how it works".
    // - /mixology and /for-kitchens: the per-vertical pages were consolidated into
    //   one "for professionals" surface under the single brand.
    const redirects: Record<string, string> = {
      '/week6': '/how-it-works',
      '/mixology': '/for-professionals',
      '/for-kitchens': '/for-professionals',
    };
    if (redirects[raw]) {
      res.writeHead(301, { Location: redirects[raw] });
      res.end();
      return true;
    }
    const routeMap: Record<string, string> = {
      '/': 'index.html',
      '/app': 'app.html',
      '/about': 'about.html',
      '/pricing': 'pricing.html',
      '/roadmap': 'roadmap.html',
      '/changelog': 'changelog.html',
      '/status': 'status.html',
      '/blog': 'blog.html',
      '/receipt': 'receipt.html',
      '/privacy': 'privacy.html',
      '/terms': 'terms.html',
      '/support': 'support.html',
      '/safety': 'safety.html',
      '/ai-search': 'ai-search.html',
      '/compare': 'compare.html',
      '/meaning': 'meaning.html',
      '/how-it-works': 'how-it-works.html',
      '/for-professionals': 'for-professionals.html',
    };
    const assetPath = routeMap[raw] ?? raw.replace(/^\//, '');
    const filePath = resolve(staticDir, assetPath);

    if (!filePath.startsWith(resolve(staticDir) + sep)) return false;

    try {
      const data = await readFile(filePath);
      const ext = assetPath.slice(assetPath.lastIndexOf('.'));
      const contentType = MIME[ext] || 'application/octet-stream';
      const scriptSrc = assetPath === 'billing-success.html' ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'";
      // analytics.js (PostHog) loads the SDK from PostHog's asset host and ships events to its ingestion
      // host. Allow those origins so the snippet works once a real key is set; with the placeholder key
      // it never loads, so this is a no-op in the un-keyed default state.
      const headers: Record<string, string> = {
        'Content-Type': contentType,
        'Content-Security-Policy': [
          "default-src 'self'",
          `${scriptSrc} https://*.posthog.com`,
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data:",
          "media-src 'self' data:",
          "object-src 'none'",
          "base-uri 'self'",
          "frame-ancestors 'none'",
          "connect-src 'self' https://*.posthog.com",
          "worker-src 'self' blob:",
        ].join('; '),
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
      };
      const cacheControl = cacheControlForExt(ext);
      if (cacheControl) headers['Cache-Control'] = cacheControl;
      res.writeHead(200, headers);
      res.end(data);
      return true;
    } catch {
      return false;
    }
  }

// Serve the machine-readable API contract. The JSON form is the source of truth (no YAML parser needed);
// the YAML form is a hand-maintained mirror. Both describe /v1/ask and /health.
  async function serveOpenApiSpec(_req: IncomingMessage, res: ServerResponse, format: 'json' | 'yaml'): Promise<void> {
    const filePath = resolve(docsDir, format === 'json' ? 'openapi.json' : 'openapi.yaml');
    try {
      const data = await readFile(filePath);
      res.writeHead(200, {
        'Content-Type': format === 'json' ? 'application/json' : 'application/yaml',
        'Cache-Control': 'public, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(data);
    } catch {
      sendJson(res, 404, { error: 'OpenAPI spec not found' });
    }
  }
  return { serveStatic, serveOpenApiSpec };
}
