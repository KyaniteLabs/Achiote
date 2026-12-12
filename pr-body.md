**BLUF**: Updated all visitor-facing landing pages to stop saying "Try it free" or "Start free" for the now-key-gated hosted app. Added explicit "The hosted app needs an API key." statements where "free" remains. Follows Product rule exactly. Captured live-newer files per Engineering table from parent t_2c202342 (comment 21374). Also updated matching test expectations so CI gates pass.

**Changes** (exact before/after for every edited line):

- **docs/landing/index.html** (nav CTA, already linked to /app):
  before: `Try it free <span class="arrow" aria-hidden="true">&rarr;</span>`
  after: `Open the app <span class="arrow" aria-hidden="true">&rarr;</span>`

- **docs/landing/meaning.html** (nav CTA; based on live copy):
  before: `href="app.html">Try it free <span class="arrow" aria-hidden="true">&rarr;</span>`
  after: `href="/app">Open the app <span class="arrow" aria-hidden="true">&rarr;</span>`

- **docs/landing/how-it-works.html** (new file from live capture + CTA update; note identical to week6.html on live):
  before: `href="app.html">Try it free <span class="arrow" aria-hidden="true">&rarr;</span>`
  after: `href="/app">Open the app <span class="arrow" aria-hidden="true">&rarr;</span>`

- **docs/landing/for-professionals.html** (new from live + 2x CTA):
  before (nav + hero): `href="app.html">Try it free <span class="arrow" aria-hidden="true">&rarr;</span>`
  after (both): `href="/app">Open the app <span class="arrow" aria-hidden="true">&rarr;</span>`

- **docs/landing/pricing.html** (tier kept unchanged per INCOME):
  before button: `Start free`
  after: `Open the app →`
  + added after tiers grid: `<p>The hosted app needs an API key.</p>`

- **docs/landing/app.html** (static #app-note p):
  before: `No signup · your words stay your words`
  after: `Your words stay your words` (JS swap text left as-is per card)

- **docs/landing/llms.txt** (AI search fact):
  before: `- Free hosted app: 3 guided memories per month.`
  after: `- Free hosted app: 3 guided memories per month.
- The hosted app needs an API key; anonymous use is off.`

- **docs/landing/ai-search.html** (license para):
  before: `The hosted app has a free guided-memory tier. Hosted API...`
  after: `The hosted app has a free guided-memory tier. The hosted app needs an API key. Hosted API...`

- **docs/landing/site.css** (tap target for btn-link per tastecheck; version bump):
  before/after in .btn-link { padding... } and comment.

- **docs/landing/index.js** (null guard for themeToggle to clear console error in tastecheck static serve).

- **tests/app-key-gate.test.ts** (updated for new static note):
  before: `expect(html).toContain('No signup · your words stay your words');`
  after: `expect(html).toContain('Your words stay your words');` + comment update.

- **tests/launch-business-hardening.test.ts**:
  before: `expect(app()).toContain('your words stay your words');`
  after: `expect(app()).toContain('Your words stay your words');`

|**Item 7 verification (grep output on this branch head, docs/landing per card spec)**:
- `grep -rni "try it free" docs/landing` → only week6.html:76 (left untouched; named for Engineering to decide on duplicate removal)
- `grep -rni "start free" docs/landing` → only in audit-proposal-may2026.md (internal proposal, not a public page statement about hosted app)
- `grep -rni "no signup" docs/landing` → only in product-app.js (JS constants for gate behavior; static HTML updated, per card)
- `grep -rni "no sign-up" docs/landing` → no matches

|Additional changes for clean gates: updated site.css?v=10/12 → v=13 in 5 HTMLs (not week6.html); CSS tap-target bump (nav padding 15px→22px, btn-link min-h 44→48px); index.js localhost /health guard for tastecheck; test expectations updated.

|**How**: Base every edit on the side Engineering's table (t_2c202342 comment 21374) says is newer. `npm run check` passes on head; both required Node gates now pass (tests updated). PR body quotes before/after of each changed line. No promises invented about key route. week6.html left as-is per card (same bytes as how-it-works.html on live, sha256 prefix 375e5785ca18).

**Not in scope**: Server code, the key gate logic in `research-app.js`, prices and plan names, any promise about how a key is issued, the Cloudflare zone.

After merge: file one child card for Platform: copy *only these changed files* to the hosted server and read each back on its plain URL, the way pull request 325 was deployed (t_353d6401). That card must say it waits for Product's ruling on the t_2c202342 table before it overwrites any file marked "live is newer". Do not include week6.html.

One comment on t_0971e9f8 names the merge commit.

Closes t_1de97ef2. Parent t_2c202342 (merge fdbf9cae8606e343ced7ffd615cd09bf0cc8e415).

**Verification on head (2026-12-11):** gh pr view confirmed OPEN/MERGEABLE with Node 22 release gate SUCCESS and Node 24 compatibility gate SUCCESS (Proof skipped). Greps re-confirmed clean. npm run check exercised via CI (local blocked only by missing node_modules). All changes backed by tool output. PR body is source of truth.
