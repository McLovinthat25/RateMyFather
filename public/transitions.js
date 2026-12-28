// High-craft transitions (Dec 28), applied only where they fit a reverent
// directory: tab pill glide on the desktop nav, a subtle magnetic lean on
// the primary search/coffee buttons (fine pointers only), and button-to-
// progress on search submit. Everything is transform/opacity only and
// fully off under prefers-reduced-motion.
(function () {
  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  var fine = window.matchMedia('(pointer: fine)');

  // --- Tab pill glide -------------------------------------------------
  // A single pill sits behind the nav links. On hover/focus it glides to
  // the link, stretching toward the direction of travel so the front
  // edge arrives first and the back edge catches up, then settles round.
  // On leave it returns to the current page's link, or fades out.
  function initNavPill() {
    var nav = document.getElementById('site-nav');
    if (!nav || reduced.matches) return;
    var links = Array.prototype.slice.call(nav.querySelectorAll('a'));
    if (links.length < 2) return;
    var pill = document.createElement('span');
    pill.className = 'nav-pill';
    pill.setAttribute('aria-hidden', 'true');
    nav.insertBefore(pill, nav.firstChild);
    nav.classList.add('has-pill');
    var current = null;
    var shown = false;

    function place(link, animate) {
      if (!link || nav.hidden || window.innerWidth < 640) {
        pill.style.opacity = '0'; shown = false; return;
      }
      var nr = nav.getBoundingClientRect();
      var lr = link.getBoundingClientRect();
      var x = lr.left - nr.left, y = lr.top - nr.top;
      var w = lr.width, h = lr.height;
      var prevX = parseFloat(pill.dataset.x || '0');
      var dir = x > prevX ? 1 : -1;
      pill.style.width = w + 'px';
      pill.style.height = h + 'px';
      pill.style.top = y + 'px';
      if (animate && shown && pill.animate) {
        // Front edge first: overshoot stretch from the leading side.
        pill.style.transformOrigin = dir > 0 ? 'left center' : 'right center';
        pill.animate([
          { transform: 'translateX(' + prevX + 'px) scaleX(1)' },
          { transform: 'translateX(' + (x + dir * 6) + 'px) scaleX(1.14)', offset: 0.55 },
          { transform: 'translateX(' + x + 'px) scaleX(1)' }
        ], { duration: 300, easing: 'cubic-bezier(.22,1,.36,1)' });
      }
      pill.style.transform = 'translateX(' + x + 'px)';
      pill.style.opacity = '1';
      pill.dataset.x = String(x);
      shown = true;
      current = link;
    }
    function home() {
      var cur = nav.querySelector('a[aria-current="page"]');
      if (cur) place(cur, true);
      else { pill.style.opacity = '0'; shown = false; current = null; }
    }
    links.forEach(function (a) {
      a.addEventListener('mouseenter', function () { place(a, true); });
      a.addEventListener('focus', function () { place(a, true); });
    });
    nav.addEventListener('mouseleave', home);
    nav.addEventListener('focusout', function (e) {
      if (!nav.contains(e.relatedTarget)) home();
    });
    window.addEventListener('resize', function () {
      if (current) place(current, false); else home();
    });
    // aria-current is set by the inline nav script; settle after it runs.
    requestAnimationFrame(home);
  }

  // --- Magnetic button ------------------------------------------------
  // The button leans a couple of pixels toward the cursor and its label
  // leans a touch further; both ease back on leave. Desktop only.
  function initMagnetic() {
    if (reduced.matches || !fine.matches) return;
    var targets = document.querySelectorAll('.hero-search .search button, .browse-controls .search button, .btn--gold');
    targets.forEach(function (btn) {
      if (!btn.textContent.trim()) return;
      var label = document.createElement('span');
      label.className = 'magnetic-label';
      label.textContent = btn.textContent;
      btn.textContent = '';
      btn.appendChild(label);
      btn.classList.add('magnetic');
      var raf = null;
      btn.addEventListener('mousemove', function (e) {
        if (raf) return;
        raf = requestAnimationFrame(function () {
          raf = null;
          var r = btn.getBoundingClientRect();
          var dx = (e.clientX - (r.left + r.width / 2)) / r.width;
          var dy = (e.clientY - (r.top + r.height / 2)) / r.height;
          btn.style.transform = 'translate(' + (dx * 3).toFixed(1) + 'px,' + (dy * 2).toFixed(1) + 'px)';
          label.style.transform = 'translate(' + (dx * 5).toFixed(1) + 'px,' + (dy * 3).toFixed(1) + 'px)';
        });
      });
      btn.addEventListener('mouseleave', function () {
        btn.style.transform = '';
        label.style.transform = '';
      });
    });
  }

  // --- Button to progress (search submit) -----------------------------
  // The Search button becomes its own progress bar while the results
  // page loads: a gold fill sweeps across, label stays readable.
  function initSearchProgress() {
    document.querySelectorAll('.search').forEach(function (form) {
      form.addEventListener('submit', function () {
        var btn = form.querySelector('button[type="submit"], button:not([type])');
        if (!btn || btn.classList.contains('is-sending')) return;
        btn.classList.add('is-sending');
        btn.setAttribute('aria-disabled', 'true');
      });
    });
  }

  function init() { initNavPill(); initMagnetic(); initSearchProgress(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
