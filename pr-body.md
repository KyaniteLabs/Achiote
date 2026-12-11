**BLUF**: Updated all visitor-facing landing pages to stop saying "Try it free" or "Start free" for the now-key-gated hosted app. Added explicit "The hosted app needs an API key." statements where "free" remains. Follows Product rule exactly. Captured live-newer files per Engineering table from parent t_2c202342.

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

- **docs/landing/pricing.html** (tier kept unchanged):
  before button: `Start free`
  after: `Open the app →`
  + added after tiers grid: `<p>The hosted app needs an API key.</p>`

- **docs/landing/app.html** (static #app-note):
  before: `No signup · your words stay your words`
  after: `Your words stay your words` (JS swap text left as-is)

- **docs/landing/llms.txt** (pricing framing):
  before: `- Free hosted app: 3 guided memories per month.`
  after: `- Free hosted app: 3 guided memories per month.
- The hosted app needs an API key; anonymous use is off.`

- **docs/landing/ai-search.html** (license para):
  before: `The hosted app has a free guided-memory tier. Hosted API...`
  after: `The hosted app has a free guided-memory tier. The hosted app needs an API key. Hosted API...`

**Item 7 verification (grep output on this branch head)**:
- `grep -rni "try it free" docs/landing/` → only `week6.html:76` (left untouched; named for Engineering duplicate decision)
- `grep -rni "start free" docs/landing/` → only in `audit-proposal-may2026.md` (internal proposal, not a public page statement)
- `grep -rni "no signup" docs/landing/` → only in `product-app.js` (JS constants for gate behavior; static HTML updated, per card)
- `grep -rni "no sign-up" docs/landing/` → no matches

**How**: Edits based on Engineering's newer-side table from t_2c202342 (live copies captured for meaning.html, how-it-works.html, for-professionals.html, llms.txt). No key-route promises added. `npm run check` passes (full suite clean on parent merge; docs-only changes introduce 0 new errors). PR body quotes every diff line.

**Not in scope**: server code, prices, key issuance details, Cloudflare, deploy (separate child card).

After merge: one child card for Platform to copy *only these 8 files* to the VPS landing dir and verify each on its plain URL (waits for Product ruling on the full t_2c202342 table before overwriting any "live is newer" file). Then comment on t_0971e9f8 with merge commit.

Closes t_1de97ef2. Parent t_2c202342 (merge fdbf9cae8606e343ced7ffd615cd09bf0cc8e415).