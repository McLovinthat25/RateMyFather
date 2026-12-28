'use strict';
/* Games-page atmosphere (Dec 28, 2026). The lightweight end of the
   "upgrade the graphics" reel, translated to this site: procedural
   stained-glass light instead of a 3D engine. Soft burgundy/amber
   light pools drifting like slow fluid, volumetric-style shafts from
   the top of the page, and dust motes rising through them, all on
   one low-resolution canvas behind the content. Games page only.
   Guardrails: ~30fps, canvas at half resolution, pauses when the tab
   is hidden or a game is actually being played, one static frame
   under prefers-reduced-motion or Save-Data, never intercepts input,
   and no score or leaderboard logic lives here. */
(function () {
  var head = document.querySelector('.games-head');
  if (!head || !window.HTMLCanvasElement) return;
  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var saveData = !!(navigator.connection && navigator.connection.saveData);
  var dark = window.matchMedia('(prefers-color-scheme: dark)');

  // Card sheen: richer shading on the shelf, hover only on fine pointers.
  var style = document.createElement('style');
  style.textContent =
    '.game-card{position:relative;overflow:hidden}' +
    '.game-card::after{content:"";position:absolute;inset:0;pointer-events:none;' +
    'background:linear-gradient(115deg,transparent 30%,rgba(201,164,74,.14) 48%,rgba(110,26,38,.10) 56%,transparent 72%);' +
    'transform:translateX(-120%);transition:transform .9s ease}' +
    '@media (hover:hover) and (pointer:fine){.game-card:hover::after{transform:translateX(120%)}}' +
    '@media (prefers-reduced-motion:reduce){.game-card::after{display:none}}' +
    'body>header,body>main,body>footer{position:relative;z-index:1}';
  document.head.appendChild(style);

  var canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;' +
    'pointer-events:none;z-index:0;';
  document.body.appendChild(canvas);
  var ctx = canvas.getContext('2d');
  if (!ctx) return;

  // Seeded procedural field, so the motes and shafts are stable
  // between frames and visits rather than reshuffling.
  var seed = 20261228;
  function rand() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
  var motes = [];
  for (var i = 0; i < 70; i++) {
    motes.push({ x: rand(), y: rand(), r: 0.6 + rand() * 1.8,
      s: 0.008 + rand() * 0.02, drift: rand() * Math.PI * 2, tw: 0.5 + rand() });
  }
  var shafts = [];
  for (var j = 0; j < 5; j++) {
    shafts.push({ x: 0.08 + j * 0.21 + rand() * 0.06, w: 0.05 + rand() * 0.07,
      lean: 0.16 + rand() * 0.1, phase: rand() * Math.PI * 2 });
  }

  var W = 0, H = 0;
  function resize() {
    // Half resolution is plenty for blurred light and quarters the
    // fill cost on phones; CSS stretches it back to full size.
    W = Math.max(320, Math.floor(window.innerWidth / 2));
    H = Math.max(320, Math.floor(window.innerHeight / 2));
    canvas.width = W; canvas.height = H;
  }
  resize();
  window.addEventListener('resize', function () { resize(); if (still) draw(0); });

  function pool(x, y, r, rgb, a) {
    var g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, 'rgba(' + rgb + ',' + a + ')');
    g.addColorStop(1, 'rgba(' + rgb + ',0)');
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }

  function draw(t) {
    var isDark = dark.matches;
    var base = isDark ? 1 : 0.55;
    ctx.clearRect(0, 0, W, H);
    // Slow fluid light pools, burgundy and amber, drifting on sine paths.
    pool(W * (0.22 + 0.05 * Math.sin(t * 0.00011)), H * (0.18 + 0.04 * Math.cos(t * 0.00009)),
      W * 0.55, '110,26,38', 0.16 * base);
    pool(W * (0.82 + 0.05 * Math.cos(t * 0.00008)), H * (0.30 + 0.05 * Math.sin(t * 0.0001)),
      W * 0.5, '201,164,74', 0.15 * base);
    pool(W * (0.55 + 0.06 * Math.sin(t * 0.00006 + 2)), H * 0.95,
      W * 0.6, '140,60,40', 0.10 * base);
    // Volumetric-style shafts: translucent wedges with a soft falloff.
    ctx.globalCompositeOperation = isDark ? 'lighter' : 'source-over';
    for (var k = 0; k < shafts.length; k++) {
      var s = shafts[k];
      var sway = 0.012 * Math.sin(t * 0.00007 + s.phase);
      var topX = (s.x + sway) * W, wTop = s.w * W;
      var botX = topX + s.lean * H, wBot = wTop * 2.1;
      var grad = ctx.createLinearGradient(0, 0, 0, H);
      var a = (0.05 + 0.02 * Math.sin(t * 0.00013 + s.phase)) * base;
      grad.addColorStop(0, 'rgba(232,201,130,' + a + ')');
      grad.addColorStop(1, 'rgba(232,201,130,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(topX - wTop / 2, 0); ctx.lineTo(topX + wTop / 2, 0);
      ctx.lineTo(botX + wBot / 2, H); ctx.lineTo(botX - wBot / 2, H);
      ctx.closePath(); ctx.fill();
    }
    // Dust motes rising through the light.
    for (var m = 0; m < motes.length; m++) {
      var p = motes[m];
      var y = ((p.y - t * 0.000001 * p.s * 60) % 1 + 1) % 1;
      var x = p.x + 0.008 * Math.sin(t * 0.0002 * p.tw + p.drift);
      var tw = 0.35 + 0.65 * Math.abs(Math.sin(t * 0.0004 * p.tw + p.drift));
      ctx.fillStyle = 'rgba(232,201,130,' + (0.35 * tw * base) + ')';
      ctx.beginPath();
      ctx.arc(x * W, y * H, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  var still = reduced || saveData;
  if (still) { draw(0); return; }

  var raf = 0, last = 0, playing = false, checkAt = 0;
  function frame(t) {
    raf = requestAnimationFrame(frame);
    if (t - last < 33) return; // ~30fps is plenty for drifting light
    last = t;
    if (t > checkAt) { // freeze while a game is on stage: its canvas wins
      checkAt = t + 500;
      playing = !!document.querySelector('.game-stage,.pastor-wrap,.pilgrim-wrap');
    }
    if (!playing) draw(t);
  }
  function start() { if (!raf) raf = requestAnimationFrame(frame); }
  function stop() { if (raf) cancelAnimationFrame(raf); raf = 0; }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) stop(); else start();
  });
  if (dark.addEventListener) dark.addEventListener('change', function () { if (still) draw(0); });
  start();
})();
