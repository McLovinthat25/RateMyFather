// Daily trivia: a round of three questions, one at a time, four
// multiple choice answers each. There is no timer, no countdown, and
// no time limit: take as long as you like on a question. A right
// answer earns 500 to 1,000 points depending on speed: answer
// instantly for 1,000, and the value decays behind the scenes to a
// floor of 500, where it stays, so a slow right answer is still worth
// 500. The decaying value is never shown while a question is open:
// the player only sees what an answer earned after answering. A
// wrong answer earns nothing for that question. After each answer
// the correct one is shown with a one-line explanation and the
// points earned, then the next question.
// Server-scored (Batch 1, Dec 8, 2026, P1-1): the homepage ships no
// questions or answers. Starting a round fetches the first question
// from /api/trivia/start; each answer index is posted to
// /api/trivia/answer, which computes correctness and points on the
// server and only then reveals the answer; /api/trivia/next issues
// the following question when Next is tapped, so reading the
// explanation never eats into the next question's decay. The final
// score post carries only the server-issued final token and the
// display name for the shared daily leaderboard (top five names and
// points for the day, most points first, fastest time breaking
// ties). The name is remembered in this browser only, so a returning
// player does not type it twice. A blocked name is refused by the
// server and the score is not saved under it; the player is asked to
// pick a different name and may save again with the same token.
// Keyboard: 1-4 or A-D answers a question, Enter moves on, so a round
// can be played without touching the mouse.
(function () {
  var root = document.getElementById('trivia');
  if (!root) return;
  var startBtn = document.getElementById('trivia-start');
  var nameInput = document.getElementById('trivia-name');
  var panel = document.getElementById('trivia-panel');
  var bestLine = document.getElementById('trivia-best');
  var board = document.getElementById('trivia-board');
  // { i, total, points, correct, ms, answered, question, token,
  //   nextToken, finalToken }
  var state = null;
  var LETTERS = ['A', 'B', 'C', 'D'];
  var NAME_KEY = 'rmf_trivia_name';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmtMs(ms) {
    var s = Math.round(ms / 1000);
    return s + (s === 1 ? ' second' : ' seconds');
  }

  function fmtPoints(n) {
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function readName() {
    var v = nameInput ? nameInput.value.trim().replace(/\s+/g, ' ') : '';
    return v || 'Anonymous';
  }

  function rememberName() {
    try {
      var v = nameInput ? nameInput.value.trim() : '';
      if (v) localStorage.setItem(NAME_KEY, v);
    } catch (e) { /* private mode: the name just is not remembered */ }
  }

  function postJson(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().then(function (d) { return { status: r.status, data: d }; });
    });
  }

  function showStartError() {
    state = null;
    if (startBtn) startBtn.hidden = false;
    if (nameInput) nameInput.disabled = false;
    panel.innerHTML = '<p class="notice">The trivia round could not be loaded. Check your connection and tap Start to try again.</p>';
  }

  function showFeedback(btn, res) {
    var d = res.data;
    state.points = d.points;
    state.correct = d.correct;
    state.nextToken = d.nextToken || null;
    state.finalToken = d.finalToken || null;
    if (typeof d.ms === 'number') state.ms = d.ms;
    panel.querySelectorAll('.trivia-answer').forEach(function (b) {
      b.disabled = true;
      if (Number(b.getAttribute('data-pos')) === d.correctIndex) b.classList.add('is-correct');
      else if (b === btn) b.classList.add('is-wrong');
    });
    var feedback = panel.querySelector('.trivia-feedback');
    var verdict = d.right ? 'Correct.' : 'Not quite.';
    var pointsLine = d.earned > 0
      ? '<p class="trivia-earned">+' + fmtPoints(d.earned) + ' points' + (d.earned >= 900 ? ' — quick!' : '') + '</p>'
      : '<p class="trivia-earned">No points for this one.</p>';
    feedback.hidden = false;
    feedback.innerHTML = '<p><strong>' + verdict + '</strong> ' + esc(d.why) + '</p>' + pointsLine
      + '<p><button type="button" class="btn btn--gold btn-pill press" id="trivia-next">'
      + (state.i + 1 >= state.total ? 'See your score' : 'Next question') + '</button></p>';
    var nextBtn = document.getElementById('trivia-next');
    nextBtn.addEventListener('click', function () {
      if (state.i + 1 >= state.total) { renderDone(); return; }
      nextBtn.disabled = true;
      postJson('/api/trivia/next', { token: state.nextToken }).then(function (r) {
        if (r.status !== 200 || !r.data || !r.data.question) { showStartError(); return; }
        state.i = r.data.index;
        state.total = r.data.total;
        state.points = r.data.points;
        state.correct = r.data.correct;
        state.question = r.data.question;
        state.token = r.data.token;
        state.answered = false;
        render();
      }).catch(showStartError);
    });
    nextBtn.focus();
  }

  function render() {
    if (!state || !state.question) { panel.innerHTML = ''; return; }
    var q = state.question;
    var html = '<p class="trivia-count">Question ' + (state.i + 1) + ' of ' + state.total + ' &middot; ' + esc(q.topic) + '</p>'
      + '<h3 class="trivia-q">' + esc(q.q) + '</h3>'
      + '<div class="trivia-answers">' + q.answers.map(function (answer, pos) {
        return '<button type="button" class="trivia-answer" data-pos="' + pos + '" aria-label="' + LETTERS[pos] + ': ' + esc(answer) + '"><span class="trivia-key" aria-hidden="true">' + LETTERS[pos] + '</span><span class="trivia-answer-text">' + esc(answer) + '</span></button>';
      }).join('') + '</div>'
      + '<p class="trivia-running">Score so far: <strong>' + fmtPoints(state.points) + ' points</strong></p>'
      + '<div class="trivia-feedback" hidden></div>';
    panel.innerHTML = html;
    panel.querySelectorAll('.trivia-answer').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (state.answered) return;
        state.answered = true;
        panel.querySelectorAll('.trivia-answer').forEach(function (b) { b.disabled = true; });
        postJson('/api/trivia/answer', {
          token: state.token,
          answerIndex: Number(btn.getAttribute('data-pos')),
        }).then(function (res) {
          if (res.status !== 200 || !res.data) { showStartError(); return; }
          showFeedback(btn, res);
        }).catch(showStartError);
      });
    });
  }

  function renderBoard(top) {
    if (!board) return;
    board.innerHTML = '';
    (top || []).forEach(function (r, i) {
      var li = document.createElement('li');
      var rank = document.createElement('span');
      rank.className = 'trivia-rank';
      rank.textContent = String(i + 1);
      var nm = document.createElement('span');
      nm.className = 'trivia-board-name';
      nm.textContent = r.name;
      var pts = document.createElement('span');
      pts.className = 'trivia-board-points';
      pts.textContent = fmtPoints(r.points) + ' pts';
      li.appendChild(rank);
      li.appendChild(nm);
      li.appendChild(pts);
      board.appendChild(li);
    });
  }

  function postScore() {
    return postJson('/api/trivia/score', { name: readName(), token: state.finalToken });
  }

  function renderDone() {
    var ms = state.ms || 0;
    var total = state.total;
    panel.innerHTML = '<h3 class="trivia-q">You scored ' + fmtPoints(state.points) + ' points.</h3>'
      + '<p class="trivia-time">' + state.correct + ' out of ' + total + ' right, finished in ' + fmtMs(ms) + '.</p>'
      + '<p class="trivia-best-update" id="trivia-best-update">Saving your score&hellip;</p>'
      + '<p><button type="button" class="btn btn--gold btn-pill press" id="trivia-again">Play again</button></p>';
    document.getElementById('trivia-again').addEventListener('click', startRound);
    // The round is over, so the name can be changed again (for example
    // when the name just typed was refused by the server).
    if (nameInput) nameInput.disabled = false;
    rememberName();
    submitAndShow();

    function submitAndShow() {
      var line = document.getElementById('trivia-best-update');
      if (line) line.textContent = 'Saving your score\u2026';
      postScore().then(function (res) {
        var d = res.data;
        if (res.status === 400 && d && d.error === 'bad name') {
          showBadName(line);
          return;
        }
        if (res.status !== 200 || !d || !d.best) {
          var l = document.getElementById('trivia-best-update');
          if (l) l.textContent = 'Your score could not be saved this time. The round still counts locally.';
          return;
        }
        applyScoreResult(res);
      }).catch(function () {
        var l = document.getElementById('trivia-best-update');
        if (l) l.textContent = 'Your score could not be saved this time. The round still counts locally.';
      });
    }

    function showBadName(line) {
      if (!line) return;
      line.textContent = 'That name cannot go on the leaderboard. Please choose a different name, then save again.';
      var retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn btn--gold btn-pill press';
      retry.textContent = 'Save with this name';
      retry.addEventListener('click', function () {
        if (nameInput) nameInput.focus();
        submitAndShow();
      });
      line.appendChild(document.createTextNode(' '));
      line.appendChild(retry);
    }

    function applyScoreResult(res) {
      var d = res.data;
      var line = document.getElementById('trivia-best-update');
      if (!d || !d.best) return;
      if (d.top) renderBoard(d.top);
      if (bestLine) {
        bestLine.textContent = "Today's best: " + d.best.name + ' \u2014 ' + fmtPoints(d.best.points) + ' points (' + d.best.correct + ' of ' + total + ' right, ' + fmtMs(d.best.ms) + ').';
      }
      if (!line) return;
      if (d.isNewBest) {
        line.textContent = "That's today's best score so far.";
      } else if (d.rank) {
        line.textContent = 'You are #' + d.rank + ' on today\u2019s leaderboard. ' + d.best.name + ' leads with ' + fmtPoints(d.best.points) + ' points.';
      } else {
        line.textContent = "Today's best is " + d.best.name + ' with ' + fmtPoints(d.best.points) + ' points.';
      }
    }
  }

  function startRound() {
    if (startBtn) startBtn.hidden = true;
    if (nameInput) nameInput.disabled = true;
    panel.innerHTML = '<p class="small">Loading today\u2019s round\u2026</p>';
    postJson('/api/trivia/start', {}).then(function (res) {
      if (res.status !== 200 || !res.data || !res.data.question) { showStartError(); return; }
      state = {
        i: res.data.index, total: res.data.total, points: res.data.points,
        correct: res.data.correct, ms: 0, answered: false,
        question: res.data.question, token: res.data.token,
        nextToken: null, finalToken: null,
      };
      render();
    }).catch(showStartError);
  }

  // Keyboard play: 1-4 or A-D picks an answer, Enter advances after one
  // and starts a fresh round from the done screen.
  document.addEventListener('keydown', function (e) {
    if (!state || !startBtn.hidden) return;
    // Once the round has been scrolled out of view, leave the keys alone.
    if (root) {
      var rect = root.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) return;
    }
    var tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === 'Enter' || e.key === ' ') {
      var againBtn = document.getElementById('trivia-again');
      if (againBtn) { e.preventDefault(); againBtn.click(); return; }
      if (state.answered) {
        var nextBtn = document.getElementById('trivia-next');
        if (nextBtn) { e.preventDefault(); nextBtn.click(); }
      }
      return;
    }
    if (state.answered) return;
    var pos = -1;
    if (e.key >= '1' && e.key <= '4') pos = Number(e.key) - 1;
    else if (/^[a-dA-D]$/.test(e.key)) pos = e.key.toLowerCase().charCodeAt(0) - 97;
    if (pos >= 0) {
      var btns = panel.querySelectorAll('.trivia-answer');
      if (btns[pos]) { e.preventDefault(); btns[pos].click(); }
    }
  });

  // Remember the name in this browser so a returning player does not
  // type it twice. The name is only a leaderboard label, nothing more.
  try {
    var saved = localStorage.getItem(NAME_KEY);
    if (saved && nameInput) nameInput.value = saved;
  } catch (e) { /* private mode */ }

  if (startBtn) startBtn.addEventListener('click', startRound);
})();
