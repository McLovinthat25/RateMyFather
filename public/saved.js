// Saved priests: localStorage-only favorites, plus the /saved page list and
// compare table. No account, no server writes, nothing leaves the browser.
(function () {
  var KEY = 'rmf_saved_priests';
  var MAX = 50;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function load() {
    try {
      var v = JSON.parse(localStorage.getItem(KEY) || '[]');
      if (!Array.isArray(v)) return [];
      return v.filter(function (n) { return Number.isSafeInteger(n) && n > 0; }).slice(0, MAX);
    } catch (e) { return []; }
  }
  function store(ids) {
    try { localStorage.setItem(KEY, JSON.stringify(ids.slice(0, MAX))); } catch (e) {}
  }
  function isSaved(id) { return load().indexOf(id) !== -1; }
  // "New reviews" marker (audit item 10): the review count seen at the
  // last /saved render is kept per priest; when the current count is
  // higher, the card says so. The baseline updates on every render, so
  // the marker shows once per batch of new reviews, not forever.
  var SEEN_KEY = 'rmf_saved_seen';
  function loadSeen() {
    try { var v = JSON.parse(localStorage.getItem(SEEN_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch (e) { return {}; }
  }
  function storeSeen(map) { try { localStorage.setItem(SEEN_KEY, JSON.stringify(map)); } catch (e) {} }
  // Mirrors server fmtAvg exactly: half-up with a float epsilon.
  function fmt(v) { return v == null ? null : (Math.round((Number(v) + 1e-9) * 10) / 10).toFixed(1); }

  function refreshButtons() {
    document.querySelectorAll('.save-btn').forEach(function (b) {
      var id = Number(b.dataset.priestId);
      var saved = isSaved(id);
      b.setAttribute('aria-pressed', saved ? 'true' : 'false');
      b.classList.toggle('is-saved', saved);
      b.innerHTML = '<span class="save-icon" aria-hidden="true">' + (saved ? '★' : '☆') + '</span><span class="save-label">' + esc(saved ? 'Saved' : (b.dataset.label || 'Save')) + '</span>';
      // Accessible name carries priest and state, and contains the
      // visible label in both states (P3-6).
      var nm = b.dataset.priestName || '';
      b.setAttribute('aria-label', saved ? 'Saved ' + nm + ', tap to remove' : (b.dataset.label || 'Save') + ' ' + nm);
    });
  }

  // Client-side card mirroring the server priestCard markup and classes.
  function cardHtml(p) {
    var n = p.n || 0;
    // Overall = homily + likability only (pace is speed, not quality),
    // matching the server-side composite.
    var avg = n ? (Number(p.homily) + Number(p.likability)) / 2 : null;
    var scoreBox = avg == null
      ? ''
      : '<span class="score-box"><span class="num">' + fmt(avg) + '</span><span class="lbl">out of 5</span></span>';
    var stars = '';
    if (avg != null) {
      // Proportional fill, same markup as the server stars.
      stars = '<span class="stars" role="img" aria-label="' + fmt(avg) + ' out of 5"><span class="stars-track" aria-hidden="true">★★★★★<span class="stars-fill w-' + Math.round(Math.min(5, Math.max(0, avg)) / 5 * 100) + '" aria-hidden="true">★★★★★</span></span></span>';
    }
    // Assignment text comes from the server (the batch API computes it
    // with the same rules as every other surface); the local fallback
    // only covers older cached responses.
    // JSON is not HTML-safe: escape at the innerHTML sink.
    var assignText = p.assignment ? esc(p.assignment) : '';
    if (!assignText) {
      var assign = [];
      if (p.parish) assign.push('Listed at ' + esc(p.parish));
      var loc = [p.city, p.state].filter(Boolean).join(', ');
      if (loc) assign.push(esc(loc));
      assignText = assign.join(' &middot; ');
    }
    var scores = avg == null ? '<span class="unrated">Not yet rated</span>' :
      '<span class="scores">Pace ' + fmt(p.pace) + ' &middot; Homily ' + fmt(p.homily) + ' &middot; Likability ' + fmt(p.likability) +
      ' <span class="count">(' + n + ' review' + (n === 1 ? '' : 's') + ')</span></span>' +
      (n === 1 ? '<span class="caveat">Based on a single review.</span>' : '');
    return '<div class="card card--ruled card-lift priest-card' + (avg == null ? ' priest-card--unrated' : '') + '">' +
      '<a class="priest-link" href="/priest/' + p.id + '">' + scoreBox +
      '<span class="priest-main"><span class="priest-name">' + esc(p.name) + '</span>' +
      '<span class="assign">' + (assignText || 'Listing details not available') + '</span>' +
      stars + (p.user_added ? '<span class="badge">Community-added profile</span>' : '') +
      (!p.user_added && p.verified ? '<span class="badge badge-verified">Assignment verified</span>' : '') +
      (p.hasNewReviews ? '<span class="badge">New review' + (p.newReviewCount === 1 ? '' : 's') + ' since you last looked</span>' : '') + scores +
      '</span><span class="chevron" aria-hidden="true">&rsaquo;</span></a>' +
      (avg == null && p.canReview !== false ? '<a class="be-first" href="/priest/' + p.id + '/review">Share the first experience</a>' : '') +
      '<button type="button" class="save-btn is-saved" data-priest-id="' + p.id + '" data-priest-name="' + esc(p.name) + '" data-label="Save" aria-pressed="true" aria-label="Saved ' + esc(p.name) + ', tap to remove"><span class="save-icon" aria-hidden="true">★</span><span class="save-label">Saved</span></button>' +
      '</div>';
  }

  // Side-by-side table, shown only with two or more saved priests. Church
  // beauty stays in its own column, labelled as the building, never mixed
  // into the priest's scores.
  function compareHtml(rows) {
    if (rows.length < 2) return '';
    function cell(p, key) { return p.n ? fmt(p[key]) : 'Not yet rated'; }
    var head = '<tr><th>Priest</th><th>Parish</th><th>City, state</th><th>Ordination</th><th>Pace</th><th>Homily</th><th>Likability</th><th>Overall</th><th>Reviews</th><th>Church beauty (building)</th></tr>';
    var body = rows.map(function (p) {
      var avg = p.n ? (Number(p.homily) + Number(p.likability)) / 2 : null;
      return '<tr><td><a href="/priest/' + p.id + '">' + esc(p.name) + '</a></td>' +
        '<td>' + esc(p.parish || '—') + '</td>' +
        '<td>' + esc([p.city, p.state].filter(Boolean).join(', ') || '—') + '</td>' +
        '<td>' + (p.ordination_year ? esc(p.ordination_year) : '—') + '</td>' +
        '<td>' + cell(p, 'pace') + '</td><td>' + cell(p, 'homily') + '</td><td>' + cell(p, 'likability') + '</td>' +
        '<td>' + (avg == null ? 'Not yet rated' : fmt(avg)) + '</td>' +
        '<td>' + p.n + '</td>' +
        '<td>' + (p.church_n ? fmt(p.church_avg) + ' (' + p.church_n + ')' : 'Not yet rated') + '</td></tr>';
    }).join('');
    return '<section class="home-section"><div class="section-head"><p class="eyebrow">Side by side</p><h2>Compare</h2>' +
      '<p class="lede">Your saved priests, side by side. Pace is speed only, not a quality grade. Church beauty rates the building, not the priest.</p></div>' +
      '<div class="table-scroll"><table class="compare-table"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div></section>';
  }

  function renderSaved() {
    var root = document.getElementById('saved-root');
    if (!root) return;
    var ids = load();
    if (!ids.length) {
      root.innerHTML = '<p>You have not saved any priests yet. When you find a priest you want to keep track of, tap <strong>Save</strong> on their card or profile.</p><p><a class="btn btn--gold btn-pill press" href="/browse">Search &amp; browse priests</a></p>';
      return;
    }
    root.innerHTML = '<p>Loading your saved priests…</p><div class="skeleton skeleton-96"></div><div class="skeleton skeleton-96"></div>';
    fetch('/api/priests/batch?ids=' + ids.join(','))
      .then(function (r) { return r.json(); })
      .then(function (rows) {
        if (!Array.isArray(rows)) rows = [];
        var found = rows.map(function (r) { return r.id; });
        // Prune ids that no longer resolve (e.g. a user-added profile that
        // was rejected), so the list never shows stale entries.
        if (found.length !== ids.length) store(found);
        if (!rows.length) {
          root.innerHTML = '<p>Your saved priests are no longer listed. <a href="/browse">Search &amp; browse priests</a> to save new ones.</p>';
          return;
        }
        var seen = loadSeen();
        rows.forEach(function (r) {
          var prev = seen[r.id];
          r.hasNewReviews = typeof prev === 'number' && (r.n || 0) > prev;
          r.newReviewCount = r.hasNewReviews ? (r.n || 0) - prev : 0;
          seen[r.id] = r.n || 0;
        });
        storeSeen(seen);
        root.innerHTML = compareHtml(rows) +
          '<section class="home-section"><div class="section-head"><p class="eyebrow">Your list</p><h2>Saved priests</h2></div>' +
          '<div class="cards">' + rows.map(cardHtml).join('') + '</div>' +
          '<p class="saved-actions"><button type="button" class="btn btn--ghost btn--sm" id="clear-saved">Clear all saved priests</button></p></section>';
        var clear = document.getElementById('clear-saved');
        if (clear) clear.addEventListener('click', function () { store([]); refreshButtons(); renderSaved(); });
        refreshButtons();
      })
      .catch(function () {
        root.innerHTML = '<p>Could not load your saved priests right now. Please try again.</p>';
      });
  }

  document.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('.save-btn') : null;
    if (!b) return;
    var id = Number(b.dataset.priestId);
    if (!id) return;
    var ids = load();
    var i = ids.indexOf(id);
    var adding = i === -1;
    if (adding) ids.push(id); else ids.splice(i, 1);
    store(ids);
    if (adding && typeof gtag === 'function') gtag('event', 'priest_save', { event_category: 'engagement' });
    refreshButtons();
    if (document.getElementById('saved-root')) renderSaved();
  });

  refreshButtons();
  renderSaved();
})();
