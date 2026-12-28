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
        // Round 8 H-8: the helper box appears only after a star is
        // tapped; before that there is no empty box on screen.
        var a = anchors[key] && anchors[key][v];
        line.hidden = !a;
        var next = a ? v + ' of 5 · ' + a.label + ': ' + a.text : '';
        if (line.textContent !== next) line.textContent = next;
      }
    }
    inputs.forEach(function (input, idx) {
      input.addEventListener('change', function () {
        refresh();
        // Squash: the chosen star stretches, then lands round.
        var label = labels[idx];
        if (label) {
          label.classList.remove('pop');
          void label.offsetWidth; // restart the animation
          label.classList.add('pop');
          setTimeout(function () { label.classList.remove('pop'); }, 420);
        }
      });
      if (labels[idx]) {
        labels[idx].addEventListener('mouseenter', function () { paint(inputs[idx].value); });
        labels[idx].addEventListener('mouseleave', function () { paint(value()); });
      }
    });
    refresh();
  });
}
// Review form status (Dec 11 shorter path): no step strip any more.
// This only keeps the "n of 3 rated" line and the ratings-complete
// class (which reveals the sticky Submit) in step with the radios.
function initReviewProgress() {
  var form = document.querySelector('form.rate-form');
  if (!form) return;
  function refresh() {
    var ratedCount = ['pace', 'homily', 'likability'].filter(function (n) {
      var c = form.querySelector('input[name="' + n + '"]:checked');
      return !!(c && c.value);
    }).length;
    var status = form.querySelector('[data-rated-status]');
    if (status) status.textContent = ratedCount + ' of 3 chosen';
    form.classList.toggle('ratings-complete', ratedCount === 3);
    // Round 8 H-8: Submit is visible from the start, disabled in
    // style and fact until all three ratings are chosen. The
    // server renders it enabled so the form still works with no
    // JavaScript; this script applies the disabled state.
    var submit = form.querySelector('[data-submit-review]');
    if (submit) {
      submit.disabled = ratedCount !== 3;
      submit.classList.toggle('is-disabled', ratedCount !== 3);
    }
  }
  form.addEventListener('change', refresh);
  // Button to progress: on submit the button becomes its own progress
  // bar (gold sweep) while the review posts, then the thank-you page
  // replaces it. Not disabled synchronously, so submission never cancels.
  form.addEventListener('submit', function () {
    var submit = form.querySelector('[data-submit-review]');
    if (!submit || submit.classList.contains('is-sending')) return;
    submit.classList.add('is-sending');
    submit.setAttribute('aria-disabled', 'true');
    submit.textContent = 'Sending your review…';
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
