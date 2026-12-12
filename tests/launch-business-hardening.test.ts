import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { askEngineSource } from './helpers/ask-engine-source.js';
import { httpServerSource } from './helpers/http-server-source.js';

const landing = () => fs.readFileSync('docs/landing/index.html', 'utf8');
const app = () => fs.readFileSync('docs/landing/app.html', 'utf8');
const appJs = () => fs.readFileSync('docs/landing/app.js', 'utf8');
const researchAppJs = () => fs.readFileSync('docs/landing/research-app.js', 'utf8');
// The HTTP surface spans src/http-server.ts + src/http/* (card t_81c865bb, L4#13).
const server = () => httpServerSource();
const askEngine = () => askEngineSource();
const telemetryCollector = () => fs.readFileSync('src/lib/telemetry-collector.ts', 'utf8');

describe('launch business hardening', () => {
  it('publishes trust, legal, safety, and support pages linked from public surfaces', () => {
    for (const page of ['about.html', 'pricing.html', 'roadmap.html', 'changelog.html', 'status.html', 'blog.html', 'receipt.html', 'receipt.js', 'privacy.html', 'terms.html', 'support.html', 'safety.html', 'ai-search.html', 'llms.txt']) {
      expect(fs.existsSync(`docs/landing/${page}`)).toBe(true);
    }

    const publicSurfaces = `${landing()}\n${app()}`;
    expect(publicSurfaces).toContain('/pricing');
    expect(publicSurfaces).toContain('/roadmap');
    expect(publicSurfaces).toContain('/blog');
    expect(publicSurfaces).toContain('/privacy');
    expect(publicSurfaces).toContain('/terms');
    expect(publicSurfaces).toContain('/support');
    expect(publicSurfaces).toContain('/safety');
    expect(publicSurfaces).toContain('/ai-search');
    expect(publicSurfaces).toContain('support@kyanitelabs.tech');
  });

  it('positions Achiote as food-memory forensics before technical MCP framing', () => {
    const page = landing();
    const appPage = app();

    expect(page).toContain("The dish you remember but can't name.");
    expect(page).toContain('food-memory forensics');
    expect(page).toContain('Memory Receipt');
    expect(page).toContain('one small taste test before you cook a full recipe');
    expect(page.indexOf("The dish you remember but can't name.")).toBeLessThan(page.indexOf('MCP'));
    expect(appPage).toContain('Food Memory Detective');
    expect(page).not.toContain('AI Food Memory Reconstruction | Source-Available MCP Server');
  });

  it('documents privacy controls, retention, deletion, and AI food-safety limits', () => {
    const privacy = fs.readFileSync('docs/landing/privacy.html', 'utf8');
    const safety = fs.readFileSync('docs/landing/safety.html', 'utf8');
    const support = fs.readFileSync('docs/landing/support.html', 'utf8');

    expect(privacy).toContain('Data deletion');
    expect(privacy).toContain('Data & memory controls');
    expect(privacy).toContain('opt in');
    expect(privacy).toContain('opt out');
    expect(privacy).toContain('Achiote still works if every optional toggle is off');
    expect(privacy).toContain('Food memories');
    expect(privacy).toContain('90 days');
    expect(safety).toContain('not medical advice');
    expect(safety).toContain('allergies');
    expect(support).toContain('Response target');
    expect(support).toContain('refund');
  });

  it('adds privacy-preserving telemetry and feedback hooks without storing prompt text', () => {
    expect(appJs()).toContain("trackEvent('ask_started'");
    expect(appJs()).toContain("trackEvent('ask_succeeded'");
    expect(appJs()).toContain("trackEvent('ask_failed'");
    expect(appJs()).toContain("trackEvent('onboarding_prompt_selected'");
    expect(appJs()).toContain('isAnalyticsConsentEnabled');
    expect(appJs()).toContain('isQualitySignalsConsentEnabled');
    expect(appJs()).toContain('consent: { analytics: true }');
    expect(appJs()).toContain('qualitySignals: isQualitySignalsConsentEnabled()');
    expect(app()).toContain('Your words stay your words');
    expect(app()).toContain('site-telemetry.js');
    expect(appJs()).toContain('consent: { analytics: true }');
    expect(landing()).toContain('/privacy#data-memory-controls');
    expect(appJs()).toContain("sendFeedback(");
    for (const eventName of [
      'feedback_closer',
      'feedback_wrong_region',
      'feedback_wrong_acid',
      'feedback_wrong_texture',
      'feedback_too_generic',
      'feedback_too_hard',
      'feedback_missed_name_correction',
    ]) {
      expect(appJs()).toContain(eventName);
      expect(telemetryCollector()).toContain(`'${eventName}'`);
    }
    expect(appJs()).not.toContain('feedback_helpful');
    expect(appJs()).not.toContain('feedback_generic');
    expect(telemetryCollector()).toContain("'receipt_downloaded'");
    expect(telemetryCollector()).toContain("'receipt_share_copied'");
    expect(telemetryCollector()).toContain("'family_questions_copied'");
    expect(telemetryCollector()).toContain("'waitlist_submitted'");
    expect(fs.readFileSync('docs/landing/index.js', 'utf8')).toContain("trackEvent('waitlist_submitted'");
    expect(fs.readFileSync('docs/landing/index.js', 'utf8')).toContain('emailDomain');
    expect(appJs()).toContain("navigator.sendBeacon('/events'");
    expect(appJs()).not.toContain("prompt_text");

    expect(server()).toContain('Forbidden origin');
    expect(server()).toContain('Telemetry rate limit exceeded');
    expect(server()).toContain("pathname === '/events'");
    expect(server()).toContain('telemetryCollector');
    expect(telemetryCollector()).toContain('ALLOWED_EVENTS');
    expect(telemetryCollector()).toContain('ALLOWED_PROPERTIES');
    expect(telemetryCollector()).toContain("'feedback_close'");
    expect(telemetryCollector()).toContain("'feedback_too_hard'");
    expect(telemetryCollector()).toContain("'feedback_missed_correction'");
    expect(server()).toContain('qualitySignalReport');
    // Ask quality-signal recording was extracted into the transport-neutral engine; the HTTP surface
    // injects the shared qualitySignalReport and the /events route still reads it.
    expect(askEngine()).toContain('buildAskQualitySignal');
    expect(askEngine()).toContain('recordQualitySignal');
    expect(server()).toContain('quality: qualitySignalReport');
    expect(server()).toContain("sendJson(res, 404, { error: 'Not found' })");
    expect(server()).not.toContain('event.payload');
    expect(askEngine()).not.toContain('event.payload');
  });

  it('removes fake testimonials and ships launch growth routes', () => {
    const page = landing();
    const sitemap = fs.readFileSync('docs/landing/sitemap.xml', 'utf8');
    const routes = server();
    const receiptPage = fs.readFileSync('docs/landing/receipt.html', 'utf8');

    expect(page).not.toContain('Simon G., first memory reconstructed');
    expect(page).not.toContain('Beta user, family recipe recovery');
    for (const route of ['/pricing', '/roadmap', '/changelog', '/status', '/blog', '/receipt']) {
      expect(routes).toContain(`'${route}':`);
      expect(sitemap).toContain(`https://achiote.kyanitelabs.tech${route}`);
    }
    expect(receiptPage).toContain('URL fragment');
    expect(appJs()).toContain('Copy Share Link');
    expect(appJs()).toContain("new URL('/receipt', window.location.origin)");
  });

  it('keeps the landing script running on every page that loads it and leaves links their destination', () => {
    // The design reconciliation (#225) removed the theme toggle and its dark-theme rules but left
    // the handler in index.js, which threw on every cold load and stopped the rest of the script.
    const indexJs = fs.readFileSync('docs/landing/index.js', 'utf8');
    const professionals = fs.readFileSync('docs/landing/for-professionals.html', 'utf8');

    expect(indexJs).not.toContain("getElementById('theme-toggle')");
    // A plan link keeps its destination: /pricing on the home page, an email on /pricing. Only a
    // [data-checkout-tier] element that is not a link starts a hosted checkout.
    expect(indexJs).toContain("querySelectorAll('[data-checkout-tier]:not(a[href])')");
    expect(indexJs).not.toContain("querySelectorAll('[data-checkout-tier]')");
    // The accent label on a dark card is gold: the deep red it replaces measured 1.63:1 there.
    expect(professionals).not.toContain('color: var(--achiote-deep)');
    expect(professionals).toContain('text-transform: uppercase; color: var(--gold); }');
    // The trust and footer link lists reach the 24 CSS px target minimum without moving a row.
    expect(landing()).toContain('.trust-links a, .footer-links a { padding: 3px 0; margin: -3px 0; }');
  });

  it('gives first-time users a concrete memory prompt scaffold', () => {
    const page = app();
    const js = researchAppJs();

    expect(page).toContain('Not sure where to start?');
    expect(page).toContain('A soup my grandmother made');
    expect(page).toContain('A cold drink from childhood');
    expect(page).toContain('A leaf-wrapped thing we lost');
    expect(page).toContain('data-category="soup"');
    expect(page).toContain('data-category="drink"');
    expect(js).toContain("getAttribute('data-category')");
    expect(js).toContain("source: 'suggestion'");
  });

  it('keeps the live tool trace readable for preview users', () => {
    const page = app();
    const js = researchAppJs();

    expect(page).toContain('.trace');
    expect(page).toContain('font-size: 1rem');
    expect(page).toContain('.trace-head');
    expect(page).toContain('.trace-list');
    expect(page).toContain('.trace-item');
    expect(js).toContain('phaseLabel');
    expect(js).toContain('Reading your memory');
    expect(js).toContain('Correcting the likely name');
    expect(js).toContain('Researching sources');
    expect(js).toContain('Building your first taste');
    expect(js).toContain("item.className = 'trace-item ' + type");
    expect(js).toContain('What Achiote is doing');
    expect(js).not.toContain('font-size:12px');
    expect(js).not.toContain('font-size:11px');
  });

  it('lets users keep the memory receipt after a successful answer', () => {
    const page = app();
    const js = researchAppJs();

    expect(page).toContain('.receipt-paper');
    expect(js).toContain("ev.type === 'receipt'");
    expect(js).toContain('renderReceipt');
    expect(js).toContain('Memory Receipt');
    expect(js).toContain('history = history.concat');
    expect(js).not.toContain("localStorage.setItem('achiote-last-memory");
  });

  it('ships a viability transcript smoke for moat regressions', () => {
    const script = fs.readFileSync('scripts/viability-transcript-smoke.mjs', 'utf8');
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };

    expect(pkg.scripts['viability:smoke']).toBe('node scripts/viability-transcript-smoke.mjs');
    expect(script).toContain('My abuela made something sour and herby');
    expect(script).toContain('thing');
    expect(script).toContain('Memory Receipt');
    expect(script).toContain('event: receipt');
    expect(script).toContain('forbiddenPatterns');
  });

  it('ships a repeatable preview ask smoke for demo-quality regressions', () => {
    const previewSmoke = fs.readFileSync('scripts/preview-ask-smoke.mjs', 'utf8');
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };

    expect(pkg.scripts['preview:smoke']).toBe('node scripts/preview-ask-smoke.mjs');
    expect(previewSmoke).toContain('ACHIOTE_PREVIEW_URL');
    expect(previewSmoke).toContain('typo_carimanola');
    expect(previewSmoke).toContain('soundalike_chikki');
    expect(previewSmoke).toContain('explicit_minimum_cue_abroad');
    expect(previewSmoke).toContain('correct_mistakes_not_literal');
    expect(previewSmoke).toContain('buyExactDishPatterns');
    expect(previewSmoke).toContain('All preview /ask quality cases passed');
  });

  it('keeps preview ask smoke friendly to copied URLs and negated buy guidance', async () => {
    const requests: string[] = [];
    const safeText = [
      'carimañola carimanola yuca cassava meat beef savory first tiny minimum verification.',
      'Chikki peanut sugar jaggery caramel snap sticky brittle.',
      'Trinidadian bake and shark fish lime vinegar acid tang chile pepper hot heat right track.',
      'coconut sugar grainy crystal crystalline chewy Ohio local grocery pantry.',
      'Your pastelay spelling is likely pasteles; correct your pastelay mistake with achiote annatto sazón orange pork first-pass tiny check.',
      "Don't buy the exact chikki candy; make a local proxy instead.",
    ].join(' ');
    let responseText = safeText;
    const server = http.createServer((request, response) => {
      requests.push(request.url ?? '');
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end([
        'event: status',
        'data: {"stage":"model"}',
        '',
        'event: tool_call',
        'data: {"name":"collect_food_memory"}',
        '',
        'event: text',
        `data: ${JSON.stringify(responseText)}`,
        '',
        'event: done',
        'data: {}',
        '',
      ].join('\n'));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('test server did not bind to a port');
      const runSmoke = () => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, ['scripts/preview-ask-smoke.mjs'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            ACHIOTE_PREVIEW_URL: `http://127.0.0.1:${address.port}/ask/`,
            ACHIOTE_PREVIEW_TIMEOUT_MS: '5000',
          },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });

      const result = await runSmoke();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(`Preview /ask smoke target: http://127.0.0.1:${address.port}/ask`);
      expect(result.stdout).toContain('All preview /ask quality cases passed');
      expect(requests).toHaveLength(5);
      expect(requests.every((url) => url === '/ask')).toBe(true);

      requests.length = 0;
      responseText = safeText.replace("Don't buy the exact chikki candy", 'Don\u2019t buy the exact chikki candy');
      const curlyApostropheResult = await runSmoke();
      expect(curlyApostropheResult.status, curlyApostropheResult.stderr).toBe(0);
      expect(curlyApostropheResult.stdout).toContain('All preview /ask quality cases passed');
      expect(requests).toHaveLength(5);
      expect(requests.every((url) => url === '/ask')).toBe(true);

      requests.length = 0;
      responseText = safeText.replace("Don't buy the exact chikki candy", 'why not buy the exact chikki candy');
      const rejectedResult = await runSmoke();
      expect(rejectedResult.status).toBe(1);
      expect(rejectedResult.stderr).toContain('preview /ask quality case(s) failed');
      expect(rejectedResult.stdout).toContain('buy (?:a|the)');
      expect(requests).toHaveLength(5);
      expect(requests.every((url) => url === '/ask')).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }, 30_000);

  it('keeps SEO and launch metadata current for trust pages', () => {
    const sitemap = fs.readFileSync('docs/landing/sitemap.xml', 'utf8');
    const robots = fs.readFileSync('docs/landing/robots.txt', 'utf8');
    const manifest = fs.readFileSync('docs/landing/manifest.json', 'utf8');
    const aiRunbook = fs.readFileSync('docs/AI_SEARCH_SUBMISSION_RUNBOOK.md', 'utf8');

    expect(landing()).toContain('application/ld+json');
    expect(landing()).toContain('ContactPoint');
    const jsonLdBlocks = [...landing().matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    expect(jsonLdBlocks.length).toBeGreaterThanOrEqual(2);
    for (const block of jsonLdBlocks) {
      expect(() => JSON.parse(block[1] ?? '')).not.toThrow();
    }
    expect(sitemap).toContain('/privacy');
    expect(sitemap).toContain('/terms');
    expect(sitemap).toContain('/support');
    expect(sitemap).toContain('/safety');
    expect(sitemap).toContain('<lastmod>2026-04-25</lastmod>');
    expect(robots).toContain('Sitemap: https://achiote.kyanitelabs.tech/sitemap.xml');
    expect(robots).toContain('User-agent: PerplexityBot');
    expect(robots).toContain('User-agent: Perplexity-User');
    expect(manifest).toContain('Achiote');
    expect(aiRunbook).toContain('Google Search Console');
    expect(aiRunbook).toContain('Bing Webmaster Tools');
    expect(aiRunbook).toContain('IndexNow');
    expect(aiRunbook).toContain('ChatGPT');
    expect(aiRunbook).toContain('Claude');
    expect(aiRunbook).toContain('Gemini');
  });

  it('documents launch operations, monitoring, support, rollback, and deletion workflow', () => {
    const runbook = fs.readFileSync('docs/LAUNCH_RUNBOOK.md', 'utf8');
    const support = fs.readFileSync('docs/landing/support.html', 'utf8');
    const privacy = fs.readFileSync('docs/landing/privacy.html', 'utf8');
    const terms = fs.readFileSync('docs/landing/terms.html', 'utf8');

    expect(runbook).toContain('npm run check');
    expect(runbook).toContain('npm run preview:smoke');
    expect(runbook).toContain('ask_failed / ask_started');
    expect(runbook).toContain('feedback_close');
    expect(runbook).toContain('feedback_missed_correction');
    expect(runbook).toContain('checkout_started / pricing_viewed');
    expect(runbook).toContain('onboarding_prompt_selected');
    expect(runbook).toContain('support@kyanitelabs.tech');
    expect(runbook).toContain('90 days');
    expect(runbook).toContain('Rollback');
    expect(runbook).toContain('deletion/export/correction');
    expect(runbook).toContain('Do not expose raw event counters on a public route');
    expect(support).toContain('What happens next');
    expect(support).toContain('Data request checklist');
    expect(privacy).toContain('privacy-preserving event dimensions');
    expect(terms).toContain('Guided-memory subscriptions');
  });

  it('sells paid-launch guided memories publicly and keeps hosted MCP/API commercial', () => {
    const page = landing();
    const aiSearch = fs.readFileSync('docs/landing/ai-search.html', 'utf8');
    const llms = fs.readFileSync('docs/landing/llms.txt', 'utf8');
    const envExample = fs.readFileSync('.env.example', 'utf8');
    const setupScript = fs.readFileSync('scripts/setup-stripe-products.mjs', 'utf8');
    const httpServer = server();

    for (const copy of ['3 guided memories', '25 guided memories', '25 guided memories, no subscription', 'Family Archive Sprint', 'from $299/month', 'pilots from $1,500']) {
      expect(page).toContain(copy);
      expect(aiSearch).toContain(copy);
      expect(llms).toContain(copy);
    }

    for (const copy of ['25 guided memories per month', 'Personal annual', '25 guided memories, no subscription', '$49', '$149']) {
      expect(setupScript).toContain(copy);
    }

    expect(page).toContain('$9');
    expect(page).toContain('$59/year');
    expect(page).toContain('$49');
    expect(page).toContain('$39');
    expect(page).toContain('Hosted API and MCP access require a commercial license');
    expect(page).toContain('data-checkout-tier="personal"');
    expect(page).toContain('data-checkout-billing="annual"');
    expect(page).toContain('data-checkout-tier="memory-pack"');
    expect(page).toContain('data-checkout-tier="family-sprint"');
    expect(page).toContain('data-checkout-tier="family"');
    expect(httpServer).toContain("billing === 'annual'");
    expect(httpServer).toContain('isSubscriptionCheckoutTier(requestedTier)');
    expect(httpServer).toContain('Use personal or family.');
    expect(httpServer).toContain('billingDb.authenticateApiKey(rawBillingKey)');
    expect(httpServer).toContain('billingDb.getCustomerIdByKeyId(billingAuth.keyId)');
    expect(httpServer).not.toContain("mode === 'payment' ? 'personal'");
    expect(httpServer).not.toContain('customerId is required');
    expect(envExample).toContain('STRIPE_PERSONAL_ANNUAL_PRICE_ID');
    expect(envExample).toContain('STRIPE_MEMORY_PACK_PRICE_ID');
    expect(envExample).toContain('STRIPE_FAMILY_SPRINT_PRICE_ID');
    expect(envExample).toContain('STRIPE_CREDIT_PACK_PRICE_ID');

    for (const stale of [
      'Achiote Pro',
      'Get Pro',
      'Pro: $19/month',
      '50 MCP calls / month',
      '5,000 MCP calls / month',
      '100,000 MCP calls / month',
      'Unlimited web reconstructions',
      '1,000 extra calls',
      'hosted API free tier',
      'A hosted HTTP API is also available',
      '$19',
      '$9 for 25 extra guided memories',
    ]) {
      expect(page).not.toContain(stale);
      expect(setupScript).not.toContain(stale);
      expect(llms).not.toContain(stale);
    }
  });

  it('ships an invented evidence-bounded sample reconstruction artifact', () => {
    const sample = fs.readFileSync('docs/landing/sample-reconstruction-artifact.md', 'utf8');

    for (const heading of ['User Fragment', 'User Said', 'Researched Facts', 'Inferred Facts', 'Unknowns', 'Minimum Viable Nostalgia Cue']) {
      expect(sample).toContain(heading);
    }
    expect(sample).toContain('invented sample');
    expect(sample).toContain('The memory may belong near');
    expect(sample).toContain('the exact dish is not proven');
    expect(sample).not.toContain('pastelay');
    expect(sample).not.toContain('carimanolla');
  });
});
