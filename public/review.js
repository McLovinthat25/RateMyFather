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
        line.textContent = a ? a.text : prompt;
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
function initReview() {
  initReviewCounters();
  initReviewStars();
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initReview);
} else {
  initReview();
}
