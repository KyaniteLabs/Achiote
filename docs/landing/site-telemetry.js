/* Achiote privacy-preserving product telemetry. No prompt text, no receipts.
   Consent gate: every event is dropped unless the visitor has explicitly opted in
   (localStorage['achiote-consent-analytics'] === 'true', written only by the
   in-app #consent-analytics toggle in analytics.js). Fail-closed on read errors. */
(function () {
  'use strict';

  var CONSENT_KEY = 'achiote-consent-analytics';

  function hasConsent() {
    try {
      if (localStorage.getItem(CONSENT_KEY) !== 'true') return false;
    } catch (_) {
      return false;
    }
    var dnt = navigator.doNotTrack || window.doNotTrack || navigator.msDoNotTrack;
    return !(dnt === '1' || dnt === 'yes');
  }

  function canonicalRoute() {
    var path = window.location.pathname.replace(/\/$/, '') || '/';
    if (path === '/app.html') return '/app';
    if (path === '/index.html') return '/';
    if (path === '/how-it-works.html') return '/how-it-works';
    if (path === '/meaning.html') return '/meaning';
    return path;
  }

  function cleanProps(props) {
    var out = {};
    var source = props && props.source;
    var category = props && props.category;
    var hasHistory = props && props.hasHistory;
    out.route = canonicalRoute();
    if (source != null) out.source = String(source).slice(0, 80);
    if (category != null) out.category = String(category).slice(0, 80);
    if (hasHistory != null) out.hasHistory = hasHistory ? 'true' : 'false';
    return out;
  }

  function track(event, props) {
    if (!event || typeof event !== 'string') return;
    if (!hasConsent()) return;
    var body = JSON.stringify({
      event: event,
      properties: cleanProps(props || {}),
      consent: { analytics: true }
    });
    try {
      if (navigator.sendBeacon) {
        navigator.sendBeacon('/events', new Blob([body], { type: 'application/json' }));
        return;
      }
      fetch('/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
        keepalive: true
      }).catch(function () {});
    } catch (_) {
      /* Telemetry must never affect the demo. */
    }
  }

  window.AchioteTelemetry = { track: track, hasConsent: hasConsent };

  document.addEventListener('DOMContentLoaded', function () {
    if (!hasConsent()) return;
    var route = canonicalRoute();
    track('page_view');
    if (route === '/app') track('app_opened');
  });

  /* If consent is granted in-session before the reload, resume immediately. */
  document.addEventListener('achiote:consent-changed', function (e) {
    if (e && e.detail && e.detail.analytics === true) track('consent_granted');
  });
})();
