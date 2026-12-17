// Search suggestions (search improvement pass, Dec 1, 2026).
// Progressive enhancement for the search boxes marked data-suggest
// (the browse page and the homepage hero): while the visitor types,
// fetch the closest real directory entries from /api/search/suggest
// and offer them in a dropdown under the box. A priest row links
// straight to his profile, a place row to that place's browse view,
// and the last row runs the search itself, which is all that happens
// with no JavaScript. Nothing here changes what a search returns; it
// only shortens the trip to a result the visitor could already reach.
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

    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');

    function close() {
      if (box) { box.remove(); box = null; }
      items = [];
      active = -1;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
    }

    function setActive(i) {
      active = i;
      items.forEach(function (a, j) { a.classList.toggle('active', j === i); });
      if (i >= 0 && items[i]) input.setAttribute('aria-activedescendant', items[i].id);
      else input.removeAttribute('aria-activedescendant');
    }

    function render(data, term) {
      close();
      var priests = data.priests || [];
      var otherPriests = data.otherPriests || [];
      var places = data.places || [];
      box = document.createElement('div');
      box.className = 'suggest-box';
      box.setAttribute('role', 'listbox');
      var uid = 'sg-' + Math.random().toString(36).slice(2, 8);
      box.id = uid;
      input.setAttribute('aria-controls', uid);
      var idx = 0;
      function addGroup(label) {
        var g = document.createElement('div');
        g.className = 'suggest-group';
        g.textContent = label;
        box.appendChild(g);
      }
      function addItem(href, main, sub, extraClass) {
        var myIdx = idx;
        var a = document.createElement('a');
        a.className = 'suggest-item' + (extraClass ? ' ' + extraClass : '');
        a.setAttribute('role', 'option');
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
      addItem('/browse?q=' + encodeURIComponent(term), 'See all results for \u201C' + term + '\u201D', '', 'suggest-all');
      host.appendChild(box);
      input.setAttribute('aria-expanded', 'true');
    }

    function query(term) {
      if (controller) controller.abort();
      controller = ('AbortController' in window) ? new AbortController() : null;
      var opts = controller ? { signal: controller.signal } : {};
      fetch('/api/search/suggest?q=' + encodeURIComponent(term), opts)
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (input.value.trim() !== term) return; // a newer keystroke owns the box now
          if (!data || (!data.priests || !data.priests.length) && (!data.otherPriests || !data.otherPriests.length) && (!data.places || !data.places.length)) {
            // Demo port: no-match says so, offers Add this priest.
            close();
            box = document.createElement('div');
            box.className = 'suggest-box';
            box.setAttribute('role', 'listbox');
            var none = document.createElement('div');
            none.className = 'suggest-group';
            none.textContent = 'No matches for that search';
            box.appendChild(none);
            var add = document.createElement('a');
            add.className = 'suggest-item';
            add.setAttribute('role', 'option');
            add.href = '/add-priest';
            add.textContent = 'Add this priest';
            box.appendChild(add);
            items = [add];
            host.appendChild(box);
            input.setAttribute('aria-expanded', 'true');
            return;
          }
          render(data, term);
        })
        .catch(function () { /* aborted or offline: leave the box as it is */ });
    }

    input.addEventListener('input', function () {
      var term = input.value.trim();
      if (timer) clearTimeout(timer);
      if (term.length < 2) { close(); return; }
      timer = setTimeout(function () { query(term); }, 160);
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
    if (form) form.addEventListener('submit', close);
  }
})();
