// Search suggestions for data-suggest boxes; exact word "owner" leads with owner sign-in.
(function () {
  var inputs = document.querySelectorAll('input[data-suggest]');
  if (!inputs.length) return;
  inputs.forEach(function (input) { attach(input); });

  function attach(input) {
    var form = input.closest('form');
    var host = input.closest('.search-field') || input.parentNode;
    if (!host) return;
    var box = null;
    var items = [];
    var active = -1;
    var timer = null;
    var controller = null;
    var glass = input.closest('.hero-search') ? ' suggest-glass' : '';

    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');

    function place() {
      if (!box) return;
      var r = host.getBoundingClientRect();
      var formEl = input.closest('.search') || host;
      var fr = formEl.getBoundingClientRect();
      box.style.left = Math.max(8, fr.left) + 'px';
      box.style.top = (r.bottom + 8) + 'px';
      box.style.width = Math.min(fr.width, window.innerWidth - 16) + 'px';
      box.style.maxHeight = Math.max(160, Math.min(430, window.innerHeight - r.bottom - 24)) + 'px';
      // Origin-aware: the menu grows out of the field being typed in.
      var originX = Math.min(92, Math.max(8, ((r.left + r.width / 2 - fr.left) / fr.width) * 100));
      box.style.setProperty('--suggest-origin', originX + '% 0');
    }
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    function close() {
      if (box) { box.remove(); box = null; }
      items = [];
      active = -1;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
    }

    function setActive(i) {
      active = i;
      items.forEach(function (a, j) { a.classList.toggle('active', j === i); a.setAttribute('aria-selected',j===i); });
      if (i >= 0 && items[i]) { input.setAttribute('aria-activedescendant', items[i].id); items[i].scrollIntoView({block:'nearest'}); }
      else input.removeAttribute('aria-activedescendant');
    }

    function render(data, term) {
      close();
      var priests = data.priests || [];
      var otherPriests = data.otherPriests || [];
      var places = data.places || [];
      box = document.createElement('div');
      box.className = 'suggest-box' + glass + (skeletonShown ? ' suggest-handoff' : '');
      box.setAttribute('role', 'listbox');
      var uid = 'sg-' + Math.random().toString(36).slice(2, 8);
      box.id = uid;
      input.setAttribute('aria-controls', uid);
      var idx = 0;
      function addGroup(label) {
        var g = document.createElement('div');
        g.className = 'suggest-group';
        g.setAttribute('role','presentation');
        g.textContent = label;
        box.appendChild(g);
      }
      function addItem(href, main, sub, extraClass) {
        var myIdx = idx;
        var a = document.createElement('a');
        a.className = 'suggest-item' + (extraClass ? ' ' + extraClass : '');
        a.setAttribute('role', 'option');
        a.setAttribute('aria-selected','false');a.tabIndex=-1;
        a.id = uid + '-' + myIdx;
        a.href = href;
        var m = document.createElement('span');
        m.className = 'suggest-main';
        m.textContent = main;
        a.appendChild(m);
        if (sub) {
          var s = document.createElement('span');
          s.className = 'suggest-sub';
          s.textContent = sub;
          a.appendChild(s);
        }
        a.addEventListener('mousemove', function () { if (active !== myIdx) setActive(myIdx); });
        box.appendChild(a);
        items.push(a);
        idx += 1;
      }
      if (data.notice) addItem('/browse?q=' + encodeURIComponent(term), 'Search is paused', data.notice, 'suggest-notice');
      if (data.owner) addItem(data.owner.href, data.owner.label, data.owner.detail, 'suggest-owner');
      if (priests.length) {
        addGroup('Current US parish priests');
        priests.forEach(function (p) { addItem('/priest/' + p.id, p.name, p.detail, ''); });
      }
      if (otherPriests.length) {
        addGroup('Other and historical listings');
        otherPriests.forEach(function (p) { addItem('/priest/' + p.id, p.name, p.detail, ''); });
      }
      if (places.length) {
        addGroup('Places');
        places.forEach(function (pl) {
          addItem(pl.href, pl.label, pl.n + (pl.n === 1 ? ' current US parish priest' : ' current US parish priests'), '');
        });
      }
      if (!data.owner && !data.notice) addItem('/browse?q=' + encodeURIComponent(term), 'See all results for \u201C' + term + '\u201D', '', 'suggest-all');
      document.body.appendChild(box);
      place();
      input.setAttribute('aria-expanded', 'true');
    }

    var skeletonShown = false;
    function showSkeleton() {
      // Skeleton handoff: shimmer rows hold the menu's shape while the
      // fetch is in flight, then the real results reveal in their place.
      close();
      box = document.createElement('div');
      box.className = 'suggest-box suggest-skeleton' + glass;
      box.setAttribute('aria-hidden', 'true');
      ['short', '', '', ''].forEach(function (kind) {
        var row = document.createElement('div');
        row.className = 'suggest-skel-row' + (kind ? ' ' + kind : '');
        box.appendChild(row);
      });
      document.body.appendChild(box);
      place();
      skeletonShown = true;
    }

    function query(term) {
      if (controller) controller.abort();
      controller = ('AbortController' in window) ? new AbortController() : null;
      var opts = controller ? { signal: controller.signal } : {};
      skeletonShown = false;
      // Only shimmer if the answer is slow enough to notice; fast
      // answers swap straight in with no skeleton flash.
      var skelTimer = setTimeout(function () {
        if (input.value.trim() === term) showSkeleton();
      }, 160);
      fetch('/api/search/suggest?q=' + encodeURIComponent(term), opts)
        .then(function (r) { return r.json(); })
        .then(function (data) {
          clearTimeout(skelTimer);
          if (input.value.trim() !== term) return; // a newer keystroke owns the box now
          if (!data || (!data.owner && (!data.priests || !data.priests.length) && (!data.otherPriests || !data.otherPriests.length) && (!data.places || !data.places.length))) {
            // Demo port: no-match says so, offers Add this priest.
            close();
            box = document.createElement('div');
            box.className = 'suggest-box' + glass;
            box.setAttribute('role', 'listbox');
            box.id = 'sg-' + Math.random().toString(36).slice(2, 8);
            input.setAttribute('aria-controls', box.id);
            var none = document.createElement('div');
            none.className = 'suggest-group';
            none.textContent = 'No matches for that search';
            box.appendChild(none);
            var add = document.createElement('a');
            add.className = 'suggest-item';
            add.setAttribute('role', 'option');
            add.href = '/add-priest';
            add.textContent = 'Add this priest';
            add.id = box.id + '-0';
            add.setAttribute('aria-selected','false'); add.tabIndex = -1;
            box.appendChild(add);
            items = [add];
            document.body.appendChild(box);
            place();
            input.setAttribute('aria-expanded', 'true');
            return;
          }
          render(data, term);
        })
        .catch(function () { clearTimeout(skelTimer); /* aborted or offline: leave the box as it is */ });
    }

    input.addEventListener('input', function () {
      var term = input.value.trim();
      if (timer) clearTimeout(timer);
      if (term.length < 2) { close(); return; }
      timer = setTimeout(function () { query(term); }, 120);
    });
    input.addEventListener('keydown', function (e) {
      if (!box || !items.length) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive((active + 1) % items.length); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((active - 1 + items.length) % items.length); }
      else if (e.key === 'Enter') {
        if (active >= 0 && items[active]) { e.preventDefault(); window.location.href = items[active].href; }
      } else if (e.key === 'Escape') { close(); }
    });
    input.addEventListener('blur', function () { setTimeout(close, 150); });
    document.addEventListener('mousedown', function (e) {
      if (box && !box.contains(e.target) && e.target !== input) close();
      else if (box && box.contains(e.target)) e.preventDefault();
    });
    if (form) form.addEventListener('submit', close);
  }
})();
