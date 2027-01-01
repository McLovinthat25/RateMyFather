// Consent + measurement (audit item 6). GA4 Consent Mode defaults are
// set to denied in the page head; this script is the visitor-facing
// half: it re-applies a stored grant on every load and wires the
// choice to gtag('consent','update'). The tag itself loads in the
// page head in cookieless mode (analytics_storage denied) on every
// page unless the visitor chose Essential only or sends GPC, so
// search traffic to priest/parish pages is counted in aggregate.
// Nothing pops up on page load:
// the consent choices open only when a visitor clicks the footer
// "Privacy & cookies" button, and a stored choice can be changed
// there at any time.
// It also fires the site's tracked engagement events, which the server
// marks on the page via data-ga-* attributes on <body> (review_submit,
// review_form_open, search, profile_view). Client-side actions
// (priest_save, chat_question, share_click) fire from
// their own scripts through the same gtag queue.
(function () {
  var KEY = 'rmf_consent';
  function stored() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function save(v) {
    try { localStorage.setItem(KEY, v); } catch (e) {}
    try { document.cookie = KEY + '=' + v + '; path=/; max-age=31536000; SameSite=Lax; Secure'; } catch (e) {}
  }
  // Mirror a stored choice into the cookie the server reads, so an
  // "Essential only" choice stops the analytics tag server-side too.
  if (stored()) save(stored());
  function loadGa() {
    if (navigator.globalPrivacyControl) return;
    if (document.querySelector('script[src*="googletagmanager.com/gtag/js"]')) return;
    window.dataLayer = window.dataLayer || [];
    if (typeof window.gtag !== 'function') {
      window.gtag = function () { window.dataLayer.push(arguments); };
      gtag('consent', 'default', { analytics_storage: 'denied', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' });
    }
    var sc = document.createElement('script');
    sc.async = true;
    sc.src = 'https://www.googletagmanager.com/gtag/js?id=G-40KVER82VY';
    document.head.appendChild(sc);
    gtag('js', new Date());
    gtag('config', 'G-40KVER82VY');
  }
  function grant() {
    if (typeof gtag === 'function') gtag('consent', 'update', { analytics_storage: 'granted' });
  }
  if (stored() === 'granted' && !navigator.globalPrivacyControl) { loadGa(); grant(); }

  var banner = document.getElementById('consent-banner');
  if (banner) {
    var allow = document.getElementById('consent-allow');
    var essential = document.getElementById('consent-essential');
    var open = document.getElementById('consent-open');
    // Dialog behaviour (R2-7): the panel only opens from the footer
    // button (never on load). Focus moves in on open and returns to
    // the footer button on close; Escape closes with no choice
    // recorded. Consent Mode defaults are untouched.
    function closePanel() {
      banner.hidden = true;
      if (open) open.focus();
    }
    if (allow) allow.addEventListener('click', function () { save('granted'); loadGa(); grant(); closePanel(); });
    if (essential) essential.addEventListener('click', function () { save('denied'); if (typeof gtag === 'function') gtag('consent', 'update', { analytics_storage: 'denied' }); closePanel(); });
    if (open) open.addEventListener('click', function () {
      banner.hidden = false;
      var first = essential || allow;
      if (first) first.focus();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !banner.hidden) closePanel();
    });
  }

  var ev = document.body && document.body.getAttribute('data-ga-event');
  if (ev && typeof gtag === 'function') {
    var params = { event_category: 'engagement' };
    var label = document.body.getAttribute('data-ga-label');
    var count = document.body.getAttribute('data-ga-count');
    if (label) params.event_label = label;
    if (count != null) params.result_count = Number(count) || 0;
    gtag('event', ev, params);
  }
})();
