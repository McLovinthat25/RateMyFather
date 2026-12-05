// Consent + measurement (audit item 6). GA4 Consent Mode defaults are
// set to denied in the page head; this script is the visitor-facing
// half: it re-applies a stored grant on every load and wires the
// choice to gtag('consent','update'). Nothing pops up on page load:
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
  function save(v) { try { localStorage.setItem(KEY, v); } catch (e) {} }
  function grant() {
    if (typeof gtag === 'function') gtag('consent', 'update', { analytics_storage: 'granted' });
  }
  if (stored() === 'granted') grant();

  var banner = document.getElementById('consent-banner');
  if (banner) {
    var allow = document.getElementById('consent-allow');
    var essential = document.getElementById('consent-essential');
    if (allow) allow.addEventListener('click', function () { save('granted'); grant(); banner.hidden = true; });
    if (essential) essential.addEventListener('click', function () { save('denied'); banner.hidden = true; });
    var open = document.getElementById('consent-open');
    if (open) open.addEventListener('click', function () { banner.hidden = false; });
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
