// Review form: live character counters for the two length-limited fields
// (written review, 2000; Mass context, 120). The maxlength attributes still
// enforce the limits server side; the counters just show where you stand.
// This script loads in <head>, so wait for the form to exist first.
function initReviewCounters() {
  function wire(field, max) {
    if (!field) return;
    var counter = document.createElement('p');
    counter.className = 'char-count small';
    counter.setAttribute('aria-live', 'polite');
    field.insertAdjacentElement('afterend', counter);
    function update() {
      var used = field.value.length;
      counter.textContent = used.toLocaleString() + ' / ' + max.toLocaleString() + ' characters';
      counter.classList.toggle('char-count-full', used >= max);
    }
    field.addEventListener('input', update);
    update();
  }
  wire(document.querySelector('textarea[name="body"]'), 2000);
  wire(document.querySelector('input[name="mass_context"]'), 120);
}
// Review form: star radio groups. Each group is five radio inputs styled
// as stars; choosing one paints the stars up to it gold and fills the
// anchor line under the group with what that star means, so the rating
// has a real basis. Anchor data comes from window.RMF_ANCHORS, rendered
// into the profile page by the server. With no JavaScript the radios
// still work as ordinary numbered radio buttons.
function initReviewStars() {
  var anchors = window.RMF_ANCHORS || {};
  document.querySelectorAll('[data-star-group]').forEach(function (group) {
    var key = group.getAttribute('data-star-group');
    var inputs = Array.prototype.slice.call(group.querySelectorAll('input[type="radio"]'));
    var labels = inputs.map(function (input) { return input.closest('label'); });
    var line = document.querySelector('[data-anchor="' + key + '"]');
    var prompt = line ? line.textContent : '';
    function value() {
      var checked = inputs.filter(function (i) { return i.checked; })[0];
      return checked ? checked.value : '';
    }
    function paint(v) {
      var n = Number(v) || 0;
      labels.forEach(function (label, idx) {
        var iv = Number(inputs[idx].value) || 0;
        label.classList.toggle('filled', iv >= 1 && iv <= n);
      });
    }
    function refresh() {
      var v = value();
      paint(v);
      if (line) {
        var a = anchors[key] && anchors[key][v];
        var next = a ? a.text : prompt;
        if (line.textContent !== next) line.textContent = next;
      }
    }
    inputs.forEach(function (input, idx) {
      input.addEventListener('change', refresh);
      if (labels[idx]) {
        labels[idx].addEventListener('mouseenter', function () { paint(inputs[idx].value); });
        labels[idx].addEventListener('mouseleave', function () { paint(value()); });
      }
    });
    refresh();
  });
}
// Review form: four-step progress indicator. The bar is decorative
// (aria-hidden); a text line under it carries the same information for
// assistive technology. A step counts as done when its questions have
// been answered: step 1 when all three priest ratings are chosen, step
// 2 when the church group has been touched (it is optional and starts
// on "No rating"), step 3 when the visit section has been touched (the
// attendance question is optional, so touching the section is what
// counts), step 4 when something is written or the single confirmation
// is ticked. Nothing here changes what the form submits; it only
// reflects state, so selections are never lost moving through the steps.
function initReviewProgress() {
  var bar = document.querySelector('[data-progress]');
  if (!bar) return;
  var form = bar.closest('form');
  if (!form) return;
  var text = document.querySelector('[data-progress-text]');
  function groupVal(name) {
    var c = form.querySelector('input[name="' + name + '"]:checked');
    return c ? c.value : null;
  }
  function done() {
    var d = {};
    d[1] = ['pace', 'homily', 'likability'].every(function (n) { return !!groupVal(n); });
    d[2] = form.dataset.touchedChurch === '1';
    d[3] = form.dataset.touchedVisit === '1';
    var body = form.querySelector('textarea[name="body"]');
    var attest = form.querySelector('input[name="attest"]');
    d[4] = !!((body && body.value.trim()) || (attest && attest.checked));
    return d;
  }
  function refresh() {
    var ratedCount = ['pace', 'homily', 'likability'].filter(function (n) { return !!groupVal(n); }).length;
    var status = form.querySelector('[data-rated-status]');
    if (status) status.textContent = ratedCount + ' of 3 rated';
    form.classList.toggle('ratings-complete', ratedCount === 3);
    var d = done();
    var count = 0;
    bar.querySelectorAll('[data-step]').forEach(function (item) {
      var on = !!d[Number(item.getAttribute('data-step'))];
      item.classList.toggle('done', on);
      if (on) count++;
    });
    if (text) {
      text.textContent = count === 0
        ? 'Most reviews take under a minute.'
        : count === 4
          ? 'All steps done. Ready to submit.'
          : count + ' of 4 steps done.';
    }
  }
  form.addEventListener('change', function (e) {
    if (e.target && e.target.name === 'church_beauty') form.dataset.touchedChurch = '1';
    if (e.target && (e.target.name === 'attendance_duration' || e.target.name === 'mass_context')) form.dataset.touchedVisit = '1';
    refresh();
  });
  form.addEventListener('input', function (e) {
    if (e.target && e.target.name === 'mass_context') form.dataset.touchedVisit = '1';
    refresh();
  });
  refresh();
}
function initReview() {
  initReviewCounters();
  initReviewStars();
  initReviewProgress();
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initReview);
} else {
  initReview();
}
